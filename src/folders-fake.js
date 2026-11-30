// Development only (?fakefolders): in-memory stand-ins for the iPhone's
// On My iPhone and iCloud Drive folders, so the folder screens can be tested in a browser.
export class FakeFolders {
  constructor() {
    // Kept in sessionStorage so a page reload doesn't wipe them.
    const saved = JSON.parse(sessionStorage.getItem('fakefolders') || 'null');
    this.files = { local: new Map(saved?.files.local), icloud: new Map(saved?.files.icloud) }; // path -> { data, modified }
    this.dirs = { local: new Set(saved?.dirs.local || ['']), icloud: new Set(saved?.dirs.icloud || ['']) };
    this.linked = saved?.linked || '';
  }
  save() {
    sessionStorage.setItem('fakefolders', JSON.stringify({
      files: { local: [...this.files.local], icloud: [...this.files.icloud] },
      dirs: { local: [...this.dirs.local], icloud: [...this.dirs.icloud] },
      linked: this.linked,
    }));
  }
  async status() { return { local: true, icloud: this.linked ? 'linked' : 'none', icloudName: this.linked }; }
  async linkFolder() { this.linked = 'Plain Office'; this.save(); return { linked: true, name: this.linked }; }
  async unlinkFolder() { this.linked = ''; this.save(); }
  parentOf(path) { return path.split('/').slice(0, -1).join('/'); }
  async list({ location, path = '' }) {
    const items = [];
    for (const d of this.dirs[location]) if (d && this.parentOf(d) === path) items.push({ name: d.split('/').pop(), path: d, folder: true, size: 0, modified: 0, downloaded: true });
    for (const [p, f] of this.files[location]) if (this.parentOf(p) === path) items.push({ name: p.split('/').pop(), path: p, folder: false, size: Math.round(f.data.length * 0.75), modified: f.modified, downloaded: true });
    return { items };
  }
  async read({ location, path }) {
    const f = this.files[location].get(path);
    if (!f) throw new Error('That file is no longer there');
    return { data: f.data };
  }
  async write({ location, path, data }) {
    let dir = this.parentOf(path);
    while (dir) { this.dirs[location].add(dir); dir = this.parentOf(dir); }
    this.files[location].set(path, { data, modified: Date.now() });
    this.save();
    return { path };
  }
  async mkdir({ location, path }) { this.dirs[location].add(path); this.save(); }
  async remove({ location, path }) {
    this.files[location].delete(path);
    this.dirs[location].delete(path);
    for (const p of [...this.files[location].keys()]) if (p.startsWith(`${path}/`)) this.files[location].delete(p);
    this.save();
  }
}
