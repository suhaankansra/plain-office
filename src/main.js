import './styles.css';
import { Capacitor } from '@capacitor/core';
import { h, icon, iconBtn, badge, toast, busy, progressBox, actionSheet, askText, confirmBox, customDialog, formatDate, formatSize, escapeHtml } from './ui.js';
import { listDocs, getDoc, saveDoc, deleteDoc, newId } from './store.js';
import { pickFiles, readBytes, importBytes, importAsText, createDoc, loaders, listenForOpenedFiles, baseName, extOf, KIND_BY_EXT } from './files.js';
import * as folders from './folders.js';
import { version } from '../package.json';
import * as defaultApp from './default-app.js';
import { canMakePages, host, isDesktopApp } from './platform.js';
import { initNativeChrome, nativeChrome } from './native-chrome.js';
import { settings, saveSettings, setEasy, firstRun } from './settings.js';
import { TEMPLATES } from './templates.js';

const root = document.getElementById('app');

// Liquid Glass look on iPhone and Mac, and on Windows over the system's Mica
// material (add ?glass to the address to preview it elsewhere).
document.documentElement.classList.add(`host-${host}`);
if (Capacitor.getPlatform() === 'ios' || host === 'macos' || host === 'windows' || new URLSearchParams(location.search).has('glass')) {
  document.documentElement.classList.add('glass');
}
if (host === 'windows' && window.plainOfficeHost?.mica) document.documentElement.classList.add('mica'); // Windows 11
const KIND_LABEL = { doc: 'Document', sheet: 'Spreadsheet', slides: 'Presentation', pdf: 'PDF' };
let closeEditor = null;
let filter = 'all';
let query = '';

// action: a tool to start straight away (e.g. 'compress' for a PDF, 'export-pdf' for an Office file).
async function openDoc(id, action) {
  const doc = await getDoc(id);
  if (!doc) return toast('That file no longer exists');
  try {
    const mod = await loaders[doc.kind]();
    root.replaceChildren();
    closeEditor = await mod.open(doc, root, (nextId) => {
      closeEditor = null;
      if (nextId) openDoc(nextId);
      else if (currentFolder) folderView(currentFolder.location, currentFolder.path);
      else showHome();
      saveBackToFolder(id);
    }, { action });
    enter();
  } catch (err) {
    console.error(err);
    toast(`Could not open “${doc.name}”`);
    showHome();
  }
}

// A document from On My iPhone / iCloud Drive goes back to its file when the editor closes.
async function saveBackToFolder(id) {
  try {
    const where = await folders.syncBack(id);
    if (!where) return;
    toast(`Saved to ${where}`);
    if (currentFolder && document.querySelector('.folder-view')) folderView(currentFolder.location, currentFolder.path);
  } catch (err) {
    console.error(err);
    toast(`Couldn't save to ${folders.LOCATION_LABEL[(await getDoc(id))?.link?.location] || 'the folder'}. Your work is safe in Plain Office.`);
  }
}

async function openFromPicker() {
  const files = await pickFiles();
  if (!files.length) return;
  await openIncoming(await readBytes(files[0]), files[0].name);
}

async function openIncoming(bytes, name) {
  try {
    const doc = await busy('Opening…', () => importBytes(bytes, name));
    if (!doc) return;
    if (closeEditor) await closeEditor();
    openDoc(doc.id);
  } catch (err) {
    console.error(err);
    if (err.unknown && await confirmBox(err.message, 'Plain Office can still show any readable text inside it.', { ok: 'Show text' })) {
      try {
        const doc = await importAsText(bytes, name);
        if (closeEditor) await closeEditor();
        openDoc(doc.id);
      } catch (e) {
        toast(e.message);
      }
      return;
    }
    toast(err.message || 'Could not open that file');
  }
}

async function newDoc(kind) {
  const doc = await createDoc(kind, `Untitled ${KIND_LABEL[kind].toLowerCase()}`);
  openDoc(doc.id);
}

// A ready-made document, spreadsheet or presentation to fill in.
async function newFromTemplate() {
  const items = (kind) => TEMPLATES.filter((t) => t.kind === kind).map((t) => ({ badge: t.kind, label: t.name, hint: t.hint, value: t.key }));
  const key = await actionSheet('Start from a template', [
    { section: 'Documents' }, ...items('doc'),
    { section: 'Spreadsheets' }, ...items('sheet'),
    { section: 'Presentations' }, ...items('slides'),
  ]);
  const t = TEMPLATES.find((x) => x.key === key);
  if (!t) return;
  const data = t.data();
  const doc = await saveDoc({ id: newId(), name: t.name, kind: t.kind, data, size: JSON.stringify(data).length });
  openDoc(doc.id);
}

async function scanDocument() {
  const { scan } = await import('./apps/scanner.js');
  const pages = await scan();
  if (!pages) return;
  const pdf = await loaders.pdf();
  const doc = await busy('Making PDF…', async () => {
    const data = await pdf.fromImageUrls(pages);
    const name = `Scan ${new Date().toLocaleDateString(undefined, { dateStyle: 'medium' })}`;
    return saveDoc({ id: newId(), name, kind: 'pdf', data, size: Math.round(pages.reduce((n, p) => n + p.url.length * 0.75, 0)) });
  });
  openDoc(doc.id);
}

// A short fade between screens.
function enter() {
  root.classList.remove('screen-in');
  void root.offsetWidth;
  root.classList.add('screen-in');
}

async function pdfMenu() {
  const choice = await actionSheet('PDF tools', [
    { icon: 'scan', label: 'Scan a document', value: 'scan' },
    { icon: 'folder', label: 'Open a PDF to edit', value: 'open' },
    { icon: 'image', label: 'Turn photos into a PDF', value: 'images' },
    { icon: 'merge', label: 'Combine several PDFs', value: 'merge' },
    { badge: 'doc', label: 'PDF to Word', hint: '.docx', value: 'docx' },
    canMakePages ? { badge: 'pages', label: 'PDF to Pages', hint: '.pages', value: 'pages' } : null,
    canMakePages ? { badge: 'key', label: 'PDF to Keynote', hint: '.key', value: 'key' } : null,
    { icon: 'grid', label: 'All PDF tools', hint: 'sign, split, compress…', value: 'tools' },
  ]);
  if (!choice) return;
  if (choice === 'tools') return switchTab('tools');
  if (choice === 'scan') return scanDocument();
  if (choice === 'docx' || choice === 'pages' || choice === 'key') return convertPdfFile(choice);
  makePdf(choice);
}

// PowerPoint (or OpenDocument, or old .ppt) -> Keynote.
async function slidesToKeynote() {
  const [file] = await pickFiles('.pptx,.ppt,.pps,.odp,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.ms-powerpoint,application/vnd.oasis.opendocument.presentation');
  if (!file) return;
  try {
    const { convertSlidesToKeynote } = await import('./apps/convert.js');
    await convertSlidesToKeynote(await readBytes(file), baseName(file.name), file.name);
  } catch (err) {
    console.error(err);
    toast(`Could not convert: ${err.message || err}`);
  }
}

// PDF -> Word, Pages or Keynote, straight from the home screen.
async function convertPdfFile(target) {
  const [file] = await pickFiles('.pdf,application/pdf');
  if (!file) return;
  try {
    const { convertPdf } = await import('./apps/convert.js');
    const id = await convertPdf(await readBytes(file), baseName(file.name), target);
    if (id) openDoc(id);
  } catch (err) {
    console.error(err);
    toast(`Could not convert: ${err.message || err}`);
  }
}

// OCR a photo into a new document.
async function textFromPhoto() {
  const choice = await actionSheet('Text from a photo', [
    { icon: 'image', label: 'Take a photo', value: 'camera' },
    { icon: 'folder', label: 'Choose a photo', value: 'library' },
  ]);
  if (!choice) return;
  const [file] = await pickFiles('image/*', false, choice === 'camera' ? 'environment' : null);
  if (!file) return;
  const box = progressBox('Reading text…');
  try {
    const [{ recognize }, { shrinkImage }] = await Promise.all([import('./ocr.js'), import('./apps/docs.js')]);
    const r = await recognize(await shrinkImage(file, 2400), (v) => box.update(`Reading text… ${Math.round(v * 100)}%`));
    if (!r.paragraphs.length) return toast('No text found in that photo');
    const data = r.paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
    const doc = await saveDoc({ id: newId(), name: `Text from ${baseName(file.name)}`, kind: 'doc', data, size: data.length });
    openDoc(doc.id);
  } catch (err) {
    console.error(err);
    toast(`Could not read the text: ${err.message || err}`);
  } finally {
    box.close();
  }
}

async function makePdf(choice) {
  const accept = choice === 'images' ? 'image/*' : '.pdf,application/pdf';
  const files = await pickFiles(accept, choice !== 'open');
  if (!files.length) return;
  try {
    const pdf = await loaders.pdf();
    const doc = await busy('Preparing…', async () => {
      const data = await pdf.fromFiles(await Promise.all(files.map(readBytes)), files.map((f) => f.name));
      const name = choice === 'images' ? 'Photos' : files.length > 1 ? 'Combined' : baseName(files[0].name);
      return saveDoc({ id: newId(), name, kind: 'pdf', data, size: files.reduce((n, f) => n + f.size, 0) });
    });
    openDoc(doc.id);
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not read those files');
  }
}

async function rowMenu(meta) {
  const choice = await actionSheet(meta.name, [
    { icon: 'edit', label: 'Rename', value: 'rename' },
    { icon: 'copy', label: 'Make a copy', value: 'copy' },
    { icon: 'trash', label: 'Delete', value: 'delete', danger: true },
  ]);
  if (choice === 'rename') {
    const name = await askText('Rename', { value: meta.name });
    if (name?.trim()) {
      const doc = await getDoc(meta.id);
      doc.name = name.trim();
      await saveDoc(doc);
    }
  } else if (choice === 'copy') {
    const doc = await getDoc(meta.id);
    await saveDoc({ ...doc, id: newId(), name: `${doc.name} (copy)`, created: undefined, link: undefined });
  } else if (choice === 'delete') {
    if (await confirmBox(`Delete “${meta.name}”?`, 'This removes it from this phone. It cannot be undone.', { ok: 'Delete', danger: true })) {
      await deleteDoc(meta.id);
      toast('Deleted');
    }
  }
  showHome();
}

// ---------- Home screen: bottom tabs (Home, Files, +, Tools, Me) ----------
let tab = 'home';
const TABS = [
  { key: 'home', label: 'Home', icon: 'home' },
  { key: 'files', label: 'Files', icon: 'folder' },
  { key: 'new' },
  { key: 'tools', label: 'Tools', icon: 'grid' },
  { key: 'me', label: 'Me', icon: 'user' },
];

function fileRow(d) {
  return h('div', { class: 'file-item' },
    h('button', { class: 'file-row', onClick: () => openDoc(d.id) },
      badge(d.kind, true),
      h('div', { class: 'meta' },
        h('div', { class: 'name' }, d.name),
        h('div', { class: 'sub' }, [d.readOnly && 'Read only', KIND_LABEL[d.kind], formatDate(d.updated), formatSize(d.size)].filter(Boolean).join(' · ')))),
    iconBtn('more', `More options for ${d.name}`, () => rowMenu(d)));
}

// limit: show only the most recent few (Home); otherwise use the Files filters.
async function renderList(el, { limit = 0 } = {}) {
  let docs = await listDocs();
  if (limit) docs = docs.slice(0, limit);
  else docs = docs.filter((d) => (filter === 'all' || d.kind === filter) && (!query || d.name.toLowerCase().includes(query.toLowerCase())));
  if (!docs.length) {
    el.replaceChildren(!limit && (query || filter !== 'all')
      ? h('div', { class: 'empty' }, 'No files match.')
      : h('div', { class: 'empty' }, icon('file'), h('strong', {}, 'No files yet'), h('span', {}, 'Tap + to make one, open a file from your phone, or scan a page.')));
    return;
  }
  el.replaceChildren(h('div', { class: 'file-list' }, docs.map(fileRow)));
}

const header = (title, ...extra) => h('div', { class: 'home-head' }, h('h1', {}, title), ...extra);
const section = (title, ...extra) => h('div', { class: 'section-row' }, h('div', { class: 'section-title' }, title), ...extra);

// Easy mode: a few big buttons that say what they do in plain words.
function easyHome(list) {
  const card = (art, title, text, onClick) => h('button', { class: 'easy-card', onClick }, art, h('strong', {}, title), h('span', {}, text));
  return [
    header('Plain Office', h('img', { src: './icon.svg', alt: '', class: 'head-logo' })),
    h('p', { class: 'easy-hello' }, 'What would you like to do?'),
    h('div', { class: 'easy-grid' },
      card(badge('doc'), 'Write', 'a letter, a story, homework', () => newDoc('doc')),
      card(badge('sheet'), 'Make a table', 'lists, sums, money', () => newDoc('sheet')),
      card(badge('slides'), 'Make a slideshow', 'pictures and words to show', () => newDoc('slides')),
      card(h('div', { class: 'badge pdf' }, icon('scan')), 'Scan paper', 'take a photo of a page', scanDocument),
      card(h('div', { class: 'badge plain' }, icon('folder')), 'Open a file', 'from this device', openFromPicker),
      card(h('div', { class: 'badge plain' }, icon('star')), 'Use a template', 'ready-made pages to fill in', newFromTemplate)),
    section('Your files', h('button', { class: 'link-btn', onClick: () => switchTab('files') }, 'See all')),
    list,
  ];
}

function homeTab() {
  if (settings.easy) {
    const files = h('div');
    renderList(files, { limit: 5 });
    return easyHome(files);
  }
  const tile = (kind, label, onClick) => h('button', { class: 'new-tile', onClick }, badge(kind), label);
  const list = h('div');
  renderList(list, { limit: 8 });
  return [
    header('Plain Office', h('img', { src: './icon.svg', alt: '', class: 'head-logo' })),
    h('button', { class: 'search', onClick: () => switchTab('files', true) }, icon('search'), h('span', {}, 'Search files')),
    h('div', { class: 'new-grid' },
      tile('doc', 'Document', () => newDoc('doc')),
      tile('sheet', 'Sheet', () => newDoc('sheet')),
      tile('slides', 'Slides', () => newDoc('slides')),
      tile('pdf', 'PDF', pdfMenu)),
    h('div', { class: 'action-row' },
      h('button', { class: 'open-btn', onClick: openFromPicker }, icon('folder'), 'Open a file'),
      h('button', { class: 'open-btn', onClick: scanDocument }, icon('scan'), 'Scan')),
    h('button', { class: 'open-btn template-btn', onClick: newFromTemplate }, icon('star'), 'Start from a template'),
    section('Recent', h('button', { class: 'link-btn', onClick: () => switchTab('files') }, 'See all')),
    list,
  ];
}

function filesTab(focusSearch) {
  const list = h('div');
  const chips = h('div', { class: 'chips' });
  const renderChips = () => chips.replaceChildren(...[['all', 'All'], ['doc', 'Docs'], ['sheet', 'Sheets'], ['slides', 'Slides'], ['pdf', 'PDFs']].map(([key, label]) =>
    h('button', { class: `chip${filter === key ? ' on' : ''}`, onClick: () => { filter = key; renderChips(); renderList(list); } }, label)));
  renderChips();
  renderList(list);
  const input = h('input', { type: 'search', placeholder: 'Search files', value: query, onInput: (e) => { query = e.target.value; renderList(list); } });
  if (focusSearch) setTimeout(() => input.focus(), 50);
  return [
    header('Files', iconBtn('folder', 'Open a file from your phone', openFromPicker)),
    ...(folders.foldersSupported ? locationsList() : []),
    h('label', { class: 'search' }, icon('search'), input),
    chips,
    list,
  ];
}

// ---------- Folders in the Files app: On My iPhone and iCloud Drive (iOS) ----------

let currentFolder = null; // { location, path } while a folder is on screen

function locationsList() {
  const icloudHint = h('span', { class: 'hint' });
  folders.status().then((s) => { icloudHint.textContent = s.icloud === 'none' ? 'Set up' : s.icloud === 'linked' ? s.icloudName : ''; }).catch(() => {});
  const row = (iconName, location, hint) => h('button', { class: 'menu-row', onClick: () => openLocation(location) },
    icon(iconName), h('span', { class: 'label' }, folders.LOCATION_LABEL[location]), hint, icon('right'));
  return [
    section('Locations'),
    h('div', { class: 'menu-list locations' },
      row('folder', 'icloud', icloudHint),
      row('folder', 'local', null)),
  ];
}

async function openLocation(location) {
  if (location === 'icloud' && (await folders.status()).icloud === 'none') {
    const ok = await confirmBox('Choose a folder in iCloud Drive',
      'Pick a folder for Plain Office in iCloud Drive (or make one called “Plain Office”). Your files there show up on your other Apple devices too.',
      { ok: 'Choose Folder' });
    if (!ok) return;
    const { linked } = await folders.linkICloudFolder();
    if (!linked) return;
  }
  folderView(location, '');
}

function folderUp() {
  const { location, path } = currentFolder;
  if (!path) { tab = 'files'; showHome(); return; }
  folderView(location, path.split('/').slice(0, -1).join('/'));
}

const FILE_KIND = (name) => {
  const ext = extOf(name);
  if (ext === 'pages' || ext === 'key') return ext;
  return KIND_BY_EXT[ext] || null;
};

async function folderView(location, path) {
  currentFolder = { location, path };
  const title = path ? path.split('/').pop() : folders.LOCATION_LABEL[location];
  const list = h('div', { class: 'folder-list' }, h('div', { class: 'empty' }, 'Loading…'));
  const buttons = [
    iconBtn('folder', 'New folder', newFolderHere),
    iconBtn('plus', 'New file in this folder', newFileHere),
  ];
  const status = location === 'icloud' ? await folders.status().catch(() => ({})) : {};
  if (location === 'icloud' && !path && status.icloud === 'linked') buttons.push(iconBtn('more', 'iCloud Drive folder options', icloudOptions));
  const bar = h('header', { class: 'topbar' },
    iconBtn('back', 'Back', folderUp),
    h('button', { class: 'title', 'aria-label': title, onClick: () => {} }, h('span', {}, title),
      h('small', {}, location === 'icloud' && status.icloud === 'linked' && !path ? `iCloud Drive › ${status.icloudName}` : path ? folders.LOCATION_LABEL[location] : 'Plain Office')),
    ...buttons);
  root.replaceChildren(h('main', { class: 'home folder-view' }, bar, list));
  enter();

  let items;
  try {
    items = await folders.list(location, path);
  } catch (err) {
    console.error(err);
    list.replaceChildren(h('div', { class: 'empty' }, icon('folder'), h('strong', {}, "Can't open this folder"), h('span', {}, err.message || '')));
    return;
  }
  if (!currentFolder || currentFolder.location !== location || currentFolder.path !== path) return;
  if (!items.length) {
    list.replaceChildren(h('div', { class: 'empty' }, icon('folder'), h('strong', {}, 'This folder is empty'),
      h('span', {}, 'Tap + to make a document here. Files you put in this folder with the Files app show up here too.')));
    return;
  }
  const row = (item) => {
    const kind = item.folder ? null : FILE_KIND(item.name);
    const art = item.folder ? h('div', { class: 'badge plain sm' }, icon('folder')) : kind ? badge(kind, true) : h('div', { class: 'badge plain sm' }, icon('file'));
    const sub = item.folder ? 'Folder' : [item.downloaded ? null : 'In iCloud', formatDate(item.modified), formatSize(item.size)].filter(Boolean).join(' · ');
    return h('div', { class: 'file-item' },
      h('button', { class: 'file-row', onClick: () => (item.folder ? folderView(location, item.path) : openFromFolder(location, item)) },
        art, h('div', { class: 'meta' }, h('div', { class: 'name' }, item.name), h('div', { class: 'sub' }, sub))),
      iconBtn('more', `More options for ${item.name}`, () => folderItemMenu(location, item)));
  };
  list.replaceChildren(h('div', { class: 'file-list' }, items.map(row)));

  async function newFolderHere() {
    const name = (await askText('New folder', { placeholder: 'Folder name', ok: 'Create' }))?.trim().replace(/[\\/:]+/g, '-');
    if (!name) return;
    try {
      await folders.makeFolder(location, [path, name].filter(Boolean).join('/'));
      folderView(location, path);
    } catch (err) {
      toast(err.message || "Couldn't make that folder");
    }
  }

  async function newFileHere() {
    const kind = await actionSheet('New in this folder', [
      { badge: 'doc', label: 'Document', hint: '.docx', value: 'doc' },
      { badge: 'sheet', label: 'Spreadsheet', hint: '.xlsx', value: 'sheet' },
      { badge: 'slides', label: 'Presentation', hint: '.pptx', value: 'slides' },
    ]);
    if (!kind) return;
    const name = (await askText('Name', { value: `Untitled ${KIND_LABEL[kind].toLowerCase()}`, ok: 'Create' }))?.trim().replace(/[\\/:]+/g, '-');
    if (!name) return;
    const doc = await createDoc(kind, name);
    doc.link = { location, path: await folders.freePath(location, path, `${name}.${folders.DEFAULT_EXT[kind]}`), synced: 0 };
    await saveDoc(doc);
    openDoc(doc.id);
  }

  async function icloudOptions() {
    const choice = await actionSheet('iCloud Drive folder', [
      { icon: 'folder', label: 'Choose a different folder', value: 'change' },
      { icon: 'x', label: 'Stop using this folder', hint: 'Files stay in iCloud Drive', value: 'unlink' },
    ]);
    if (choice === 'change') {
      const { linked } = await folders.linkICloudFolder();
      if (linked) folderView('icloud', '');
    } else if (choice === 'unlink') {
      await folders.unlinkICloudFolder();
      tab = 'files';
      showHome();
    }
  }
}

async function folderItemMenu(location, item) {
  const choice = await actionSheet(item.name, [
    item.folder ? null : { icon: 'edit', label: 'Open', value: 'open' },
    { icon: 'trash', label: 'Delete', value: 'delete', danger: true },
  ].filter(Boolean));
  if (choice === 'open') return openFromFolder(location, item);
  if (choice === 'delete') {
    const what = item.folder ? 'the folder and everything in it' : 'the file';
    if (!await confirmBox(`Delete “${item.name}”?`, `This deletes ${what} from ${folders.LOCATION_LABEL[location]}.`, { ok: 'Delete', danger: true })) return;
    try {
      await folders.removeItem(location, item.path);
      toast('Deleted');
    } catch (err) {
      toast(err.message || "Couldn't delete it");
    }
    folderView(currentFolder.location, currentFolder.path);
  }
}

async function openFromFolder(location, item) {
  const docs = await listDocs();
  const existing = docs.find((d) => d.link?.location === location && d.link?.path === item.path);
  // Already in Plain Office and the file hasn't changed since: open that copy.
  if (existing && item.modified <= (existing.link.synced || 0)) return openDoc(existing.id);
  try {
    const bytes = await busy(item.downloaded ? 'Opening…' : 'Downloading from iCloud…', () => folders.readFile(location, item.path));
    const doc = await busy('Opening…', () => importBytes(bytes, item.name));
    if (!doc) return;
    if (existing) await deleteDoc(existing.id); // the file changed somewhere else: use the new version
    doc.link = { location, path: item.path, synced: Date.now() };
    await saveDoc(doc, { touch: false });
    openDoc(doc.id);
  } catch (err) {
    console.error(err);
    toast(err.message || `Couldn't open “${item.name}”`);
  }
}

// A PDF tool from the Tools tab: pick a PDF, open it, and start the tool.
async function pdfTool(action) {
  const [file] = await pickFiles('.pdf,application/pdf');
  if (!file) return;
  try {
    const bytes = await readBytes(file);
    const doc = await busy('Opening…', () => importBytes(bytes, file.name));
    if (!doc) return;
    if (doc.kind !== 'pdf') return toast('Please choose a PDF');
    openDoc(doc.id, action);
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not open that PDF');
  }
}

// Word, Excel, PowerPoint (and every other format Plain Office reads) -> PDF.
async function officeToPdf() {
  const [file] = await pickFiles();
  if (!file) return;
  try {
    const bytes = await readBytes(file);
    const doc = await busy('Opening…', () => importBytes(bytes, file.name));
    if (!doc) return;
    if (doc.kind === 'pdf') return toast('That is already a PDF');
    openDoc(doc.id, 'export-pdf');
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not open that file');
  }
}

let allTools = false; // Easy mode: the full list is one tap away.

function toolsTab() {
  const tool = (art, label, onClick) => h('button', { class: 'tool', onClick }, h('div', { class: 'tool-art' }, art), h('span', {}, label));
  const arrow = () => h('span', { class: 'tool-arrow' }, '→');
  const pdf = () => badge('pdf', true);
  const grid = (...items) => h('div', { class: 'tools' }, ...items.filter(Boolean));
  if (settings.easy && !allTools) {
    return [
      header('Tools'),
      h('p', { class: 'tools-intro' }, 'The things people do most. Everything works without the internet.'),
      grid(
        tool([icon('scan')], 'Scan paper', scanDocument),
        tool([icon('sign')], 'Sign a PDF', () => pdfTool('sign')),
        tool([icon('checklist')], 'Fill in a form', () => pdfTool('form')),
        tool([icon('speaker')], 'Read a PDF aloud', () => pdfTool('read')),
        tool([icon('image'), arrow(), pdf()], 'Photos to PDF', () => makePdf('images')),
        tool([icon('merge')], 'Join PDFs together', () => makePdf('merge')),
        tool([pdf(), arrow(), badge('doc', true)], 'PDF to Word', () => convertPdfFile('docx')),
        tool([badge('doc', true), arrow(), pdf()], 'Save a file as PDF', officeToPdf),
        tool([icon('scan'), arrow(), badge('doc', true)], 'Text from a photo', textFromPhoto),
        tool([icon('lock')], 'Lock with a password', () => pdfTool('protect'))),
      h('button', { class: 'open-btn more-tools', onClick: () => { allTools = true; showHome(); } }, icon('grid'), 'Show all tools'),
    ];
  }
  return [
    header('Tools'),
    h('p', { class: 'tools-intro' }, 'Everything works offline, on this device.'),
    section('Create & edit PDFs'),
    grid(
      tool([icon('scan')], 'Scan a document', scanDocument),
      tool([pdf(), arrow(), icon('edit')], 'Edit a PDF', () => makePdf('open')),
      tool([icon('checklist')], 'Fill in a form', () => pdfTool('form')),
      tool([icon('sign')], 'Sign a PDF', () => pdfTool('sign')),
      tool([icon('notes')], 'Comment', () => pdfTool('note')),
      tool([icon('stamp')], 'Stamps', () => pdfTool('stamp')),
      tool([icon('drop')], 'Watermark', () => pdfTool('watermark')),
      tool([icon('hash')], 'Page numbers', () => pdfTool('numbers')),
      tool([icon('toc')], 'Header & footer', () => pdfTool('header'))),
    section('Organize'),
    grid(
      tool([icon('merge')], 'Combine PDFs', () => makePdf('merge')),
      tool([icon('cut')], 'Split a PDF', () => pdfTool('split')),
      tool([icon('copy')], 'Extract pages', () => pdfTool('extract')),
      tool([icon('pages')], 'Rotate & reorder', () => pdfTool('pages')),
      tool([icon('compress')], 'Reduce size', () => pdfTool('compress')),
      tool([icon('info')], 'Properties', () => pdfTool('props'))),
    section('Protect'),
    grid(
      tool([icon('lock')], 'Add a password', () => pdfTool('protect')),
      tool([icon('key')], 'Remove password', () => pdfTool('unlock')),
      tool([icon('redact')], 'Redact', () => pdfTool('redact'))),
    section('Convert from PDF'),
    grid(
      tool([pdf(), arrow(), badge('doc', true)], 'PDF to Word', () => convertPdfFile('docx')),
      tool([pdf(), arrow(), badge('sheet', true)], 'PDF to Excel', () => pdfTool('toXlsx')),
      tool([pdf(), arrow(), badge('slides', true)], 'PDF to PowerPoint', () => pdfTool('toPptx')),
      tool([pdf(), arrow(), icon('image')], 'PDF to pictures', () => pdfTool('toImages')),
      canMakePages ? tool([pdf(), arrow(), badge('pages', true)], 'PDF to Pages', () => convertPdfFile('pages')) : null,
      canMakePages ? tool([pdf(), arrow(), badge('key', true)], 'PDF to Keynote', () => convertPdfFile('key')) : null,
      tool([pdf(), arrow(), icon('type')], 'Edit PDF text', () => convertPdfFile('doc'))),
    canMakePages ? section('Convert presentations') : null,
    canMakePages ? grid(
      tool([badge('slides', true), arrow(), badge('key', true)], 'PowerPoint to Keynote', slidesToKeynote)) : null,
    section('Convert to PDF'),
    grid(
      tool([badge('doc', true), badge('sheet', true), badge('slides', true), arrow(), pdf()], 'Office to PDF', officeToPdf),
      tool([icon('image'), arrow(), pdf()], 'Photos to PDF', () => makePdf('images'))),
    section('Text'),
    grid(
      tool([icon('scan'), arrow(), badge('doc', true)], 'Text from photo', textFromPhoto),
      tool([pdf(), arrow(), icon('search')], 'Find in a PDF', () => pdfTool('find')),
      tool([pdf(), arrow(), icon('type')], 'Make scans searchable', () => pdfTool('ocr'))),
    settings.easy ? h('button', { class: 'open-btn more-tools', onClick: () => { allTools = false; showHome(); } }, icon('up'), 'Show fewer tools') : null,
  ];
}

function meTab() {
  const row = (iconName, label, hint, onClick) => h(onClick ? 'button' : 'div', { class: 'menu-row', onClick },
    icon(iconName), h('span', { class: 'label' }, label), hint ? h('span', { class: 'hint' }, hint) : null, onClick ? icon('right') : null);
  const storage = h('span', { class: 'hint' });
  navigator.storage?.estimate?.().then(({ usage }) => { storage.textContent = formatSize(usage); }).catch(() => {});
  // On/off rows and the text size picker. Changes show straight away.
  const toggle = (iconName, label, hint, on, set) => h('button', { class: 'menu-row', role: 'switch', 'aria-checked': String(!!on), onClick: () => { set(!on); showHome(); } },
    icon(iconName), h('span', { class: 'label' }, label, hint ? h('small', {}, hint) : null), h('span', { class: `switch${on ? ' on' : ''}` }));
  const sizes = [['normal', 'Normal'], ['large', 'Large'], ['xlarge', 'Largest']];
  const textSize = h('div', { class: 'menu-row text-size' }, icon('type'), h('span', { class: 'label' }, 'Text size'),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Text size' }, sizes.map(([value, label]) =>
      h('button', { class: `seg-btn${settings.text === value ? ' on' : ''}`, 'aria-pressed': String(settings.text === value), onClick: () => { saveSettings({ text: value }); showHome(); } }, label))));
  return [
    header('Me'),
    h('div', { class: 'me-card' },
      h('img', { src: './icon.svg', alt: '' }),
      h('div', {}, h('strong', {}, 'Plain Office'), h('span', {}, `Version ${version}`))),
    section('Make it easier to use'),
    h('div', { class: 'menu-list' },
      toggle('hand', 'Easy mode', 'Big buttons, plain words, fewer choices', settings.easy, setEasy),
      textSize,
      // iPhone's own bars already follow the phone's settings.
      nativeChrome ? null : toggle('notes', 'Button names', 'Show a word under each toolbar button', settings.labels, (on) => saveSettings({ labels: on })),
      toggle('circle', 'Stronger colours', 'Darker words and clearer outlines', settings.contrast, (on) => saveSettings({ contrast: on }))),
    section('About'),
    h('div', { class: 'menu-list' },
      defaultApp.supported() ? row('check', 'Open documents with Plain Office', null, defaultApp.showDefaultApps) : null,
      h('div', { class: 'menu-row' }, icon('file'), h('span', { class: 'label' }, 'Storage used'), storage),
      row('shield', 'Privacy', 'No internet, no tracking', () => toast('Your files stay on this device. Plain Office has no internet access, accounts, ads or tracking.')),
      row('info', 'Free and open source', 'MIT licence')),
    h('p', { class: 'me-note' }, 'Source code: github.com/suhaankansra/plain-office'),
  ];
}

async function newMenu() {
  const choice = await actionSheet('Create new', [
    { badge: 'doc', label: 'Document', value: 'doc' },
    { badge: 'sheet', label: 'Spreadsheet', value: 'sheet' },
    { badge: 'slides', label: 'Presentation', value: 'slides' },
    { badge: 'pdf', label: 'PDF', hint: 'scan, photos, combine', value: 'pdf' },
    { icon: 'star', label: 'From a template', hint: 'letter, CV, budget…', value: 'template' },
    { icon: 'folder', label: 'Open a file', value: 'open' },
  ]);
  if (choice === 'pdf') pdfMenu();
  else if (choice === 'template') newFromTemplate();
  else if (choice === 'open') openFromPicker();
  else if (choice) newDoc(choice);
}

function switchTab(key, focusSearch = false) {
  if (key === 'new') return newMenu();
  tab = key;
  showHome(focusSearch);
}

function showHome(focusSearch = false) {
  currentFolder = null;
  const content = { home: homeTab, files: filesTab, tools: toolsTab, me: meTab }[tab](focusSearch);
  const tabbar = h('nav', { class: 'tabbar', 'aria-label': 'Sections' }, TABS.map((t) => (t.key === 'new'
    ? h('button', { class: 'tab-new', 'aria-label': 'Create new', onClick: newMenu }, h('span', {}, icon('plus')))
    : h('button', { class: `tab${tab === t.key ? ' on' : ''}`, 'data-key': t.key, 'aria-current': tab === t.key ? 'page' : null, onClick: () => switchTab(t.key) }, icon(t.icon), t.label))));
  root.replaceChildren(h('main', { class: `home tab-${tab}` }, content), tabbar);
  enter();
}

// Back: close a popup, then the editor, then go back to the Home tab.
// Returns false when there's nothing to close.
function goBack() {
  const popup = [...document.querySelectorAll('.scan-view, .scrim, .present')].pop();
  if (popup) { if (popup.dismiss) popup.dismiss(); else popup.click(); return true; }
  if (closeEditor) { closeEditor(); return true; }
  if (currentFolder) { folderUp(); return true; }
  if (tab !== 'home') { switchTab('home'); return true; }
  return false;
}

// Android hardware back button; on the home screen it leaves the app.
if (Capacitor.isNativePlatform()) {
  import('@capacitor/app').then(({ App }) => {
    App.addListener('backButton', () => { if (!goBack()) App.exitApp(); });
  });
}

// Escape works like the phone's back button on Chromebooks and computers: close a menu.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.querySelector('.scan-view, .scrim, .present')) { e.preventDefault(); goBack(); }
  // Windows and Linux apps: Ctrl+N new, Ctrl+O open (the Mac app has a real menu bar for these).
  if (isDesktopApp && host !== 'macos' && e.ctrlKey && !e.shiftKey && !e.altKey && !document.querySelector('.scrim')) {
    if (e.key === 'o') { e.preventDefault(); openFromPicker(); }
    if (e.key === 'n' && !closeEditor) { e.preventDefault(); newMenu(); }
  }
});

// Hooks for the computer and Linux phone apps (macos/, windows/, linux/):
// files opened from Finder / Explorer / the file manager, menu commands, and
// confirming saved copies.
window.plainOffice = {
  open: (b64, name) => openIncoming(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), name),
  back: goBack,
  saved: (name) => toast(`Saved “${name}”`),
  command: async (id) => {
    if (id === 'open') return openFromPicker();
    if (id === 'new') return newMenu();
    if (id === 'close') return (closeEditor || document.querySelector('.scan-view, .scrim, .present')) ? goBack() : false; // else the app closes the window
    if (['doc', 'sheet', 'slides'].includes(id)) { if (closeEditor) await closeEditor(); return newDoc(id); }
    if (id === 'pdf') return pdfMenu();
    if (['home', 'files', 'tools', 'me'].includes(id)) { if (closeEditor) await closeEditor(); return switchTab(id); }
    return false;
  },
};

// Installed as a web app (Chromebooks, desktops): work offline once loaded.
// Not needed inside the phone apps, which ship their files.
const isWebsite = !Capacitor.isNativePlatform() && (location.protocol === 'https:' || location.hostname === 'localhost');
if (import.meta.env.PROD && isWebsite && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Offline mode unavailable', err));
}

// Files opened from the ChromeOS Files app (or "Open with" on desktops).
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async ({ files }) => {
    for (const handle of files || []) {
      const file = await handle.getFile();
      await openIncoming(await readBytes(file), file.name);
    }
  });
}

listenForOpenedFiles((bytes, name, err) => {
  if (err) return toast('Could not read the shared file');
  if (defaultApp.handleSample(name)) return; // our own "set as default" sample came back
  openIncoming(bytes, name);
});

// The first time the app opens: ask how it should look.
async function welcome() {
  const easy = await customDialog('Welcome to Plain Office', (box, close) => {
    const option = (value, title, text) => h('button', { class: 'welcome-option', onClick: () => close(value) }, h('strong', {}, title), h('span', {}, text));
    box.append(
      h('p', {}, 'How would you like it to look?'),
      option(false, 'Standard', 'Everything on show. Good if you have used an office app before.'),
      option(true, 'Easy', 'Bigger buttons and words, and fewer choices. Good for children, older people and anyone new to this.'),
      h('p', { class: 'welcome-note' }, 'You can change this any time in the Me tab.'));
  });
  if (easy) setEasy(true); else saveSettings();
  if (!closeEditor) showHome();
}

initNativeChrome();
showHome();

// Then, on Android, offer once to make Plain Office the app that opens documents.
setTimeout(async () => {
  if (firstRun && !closeEditor) await welcome();
  if (!closeEditor) defaultApp.maybeAsk();
}, firstRun ? 400 : 1200);
