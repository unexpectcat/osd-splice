// Folder browser (bottom-left): lazy tree of folders and relevant files.
import { h, icon, iconBtn, fileKind, fmtSize, toast } from './util.js';
import { importPaths } from './media.js';
import { store } from './store.js';

let root, treeEl, pathEl;
let showAll = localStorage.getItem('explorerShowAll') === '1';
const open = new Set(JSON.parse(localStorage.getItem('explorerOpen') || '[]'));
let selected = null;
let roots = [];

const KIND_ICON = { video: 'film', osd: 'osd', audio: 'music', srt: 'file', font: 'type', image: 'image', project: 'layers', other: 'file' };
const RELEVANT = new Set(['video', 'osd', 'audio', 'font', 'project', 'srt']);

function saveOpen() { localStorage.setItem('explorerOpen', JSON.stringify([...open].slice(-200))); }

export async function initExplorer(el) {
  root = el;
  treeEl = h('div', { class: 'tree', tabindex: '0' });
  pathEl = h('div', { class: 'tree-path muted small' });
  root.append(
    h('div', { class: 'panel-head' },
      h('div', { class: 'tabs' }, h('button', { class: 'tab active' }, 'Folders')),
      h('div', { class: 'head-actions' },
        h('label', { class: 'check small', title: 'Show every file, not only videos / OSD / sound' },
          h('input', { type: 'checkbox', checked: showAll, onchange: (e) => { showAll = e.target.checked; localStorage.setItem('explorerShowAll', showAll ? '1' : '0'); refresh(); } }), 'All files'),
        iconBtn('refresh', 'Refresh', () => refresh()))),
    h('div', { class: 'panel-body' }, treeEl), pathEl);
  roots = await window.api.roots();
  // first run: open home
  if (!open.size) open.add(roots[0].path);
  refresh();
}

async function refresh() {
  const frag = document.createDocumentFragment();
  for (const r of roots) frag.append(await node({ name: r.name, path: r.path, isDir: true, kind: r.kind }, 0));
  treeEl.replaceChildren(frag);
}

async function node(entry, depth) {
  const isOpen = entry.isDir && open.has(entry.path);
  const kind = entry.isDir ? 'dir' : fileKind(entry.path);
  const ic = entry.isDir ? (entry.kind === 'home' ? 'home' : entry.kind === 'drive' ? 'drive' : isOpen ? 'folder-open' : 'folder') : KIND_ICON[kind];
  const row = h('div', {
    class: `tree-row k-${kind}` + (selected === entry.path ? ' selected' : ''),
    style: { paddingLeft: 6 + depth * 14 + 'px' },
    draggable: entry.isDir || RELEVANT.has(kind) ? 'true' : 'false',
    title: entry.path,
    onclick: async () => {
      selected = entry.path;
      pathEl.textContent = entry.path;
      for (const r of treeEl.querySelectorAll('.tree-row.selected')) r.classList.remove('selected');
      row.classList.add('selected');
      if (entry.isDir) toggle(entry, wrap, depth);
    },
    ondblclick: () => { if (!entry.isDir) importPaths([entry.path]); },
    ondragstart: (e) => { e.dataTransfer.setData('text/x-path', entry.path); e.dataTransfer.effectAllowed = 'copy'; },
  },
  entry.isDir ? h('span', { class: 'twisty' }, icon(isOpen ? 'chevron-down' : 'chevron-right', 13)) : h('span', { class: 'twisty' }),
  icon(ic, 15, 'ti'),
  h('span', { class: 'tn' }, entry.name),
  !entry.isDir && entry.size ? h('span', { class: 'ts' }, fmtSize(entry.size)) : null,
  entry.isDir && depth > 0 ? h('button', { class: 'row-act', title: 'Import every video, OSD and sound file in this folder', onclick: (e) => { e.stopPropagation(); importPaths([entry.path]); } }, icon('download', 13), 'Import') : null,
  !entry.isDir && RELEVANT.has(kind) ? h('button', { class: 'row-act', title: 'Import', onclick: (e) => { e.stopPropagation(); importPaths([entry.path]); } }, icon('plus', 13)) : null,
  );
  const wrap = h('div', { class: 'tree-node' }, row);
  if (isOpen) wrap.append(await children(entry, depth));
  return wrap;
}

async function children(entry, depth) {
  const box = h('div', { class: 'tree-children' });
  let list;
  try { list = await window.api.list(entry.path); }
  catch { box.append(h('div', { class: 'tree-row muted', style: { paddingLeft: 20 + depth * 14 + 'px' } }, 'No access')); return box; }
  const shown = list.filter((e) => e.isDir || showAll || RELEVANT.has(fileKind(e.path)) || (fileKind(e.path) === 'image' && /^(ws_|user_)/i.test(e.name)));
  if (!shown.length) box.append(h('div', { class: 'tree-row muted small', style: { paddingLeft: 26 + depth * 14 + 'px' } }, 'empty'));
  for (const e of shown.slice(0, 2000)) box.append(await node(e, depth + 1));
  return box;
}

async function toggle(entry, wrap, depth) {
  if (open.has(entry.path)) {
    open.delete(entry.path);
    wrap.replaceWith(await node(entry, depth));
  } else {
    open.add(entry.path);
    wrap.replaceWith(await node(entry, depth));
  }
  saveOpen();
}

// Expand the tree down to a folder (used after importing).
export async function reveal(dir) {
  const parts = [];
  let p = dir;
  while (p && !roots.some((r) => r.path === p)) { parts.unshift(p); const np = p.replace(/[\\/][^\\/]+[\\/]?$/, ''); if (np === p) break; p = np || '/'; }
  if (p) open.add(p);
  parts.forEach((x) => open.add(x));
  saveOpen();
  refresh();
}
store.on('reveal-folder', reveal);
