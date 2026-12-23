// All file-system logic. No VS Code imports, so it can be tested with plain Node.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const MAIN = 'main';
/** Shown until the account has signed in once. After that the name is always its email. */
export const NEW_NAME = 'New account';

/** Conversation data. Linked, so every shared account sees the same chats. */
export const HISTORY_DIRS = ['projects', 'file-history', 'plans', 'tasks', 'paste-cache', 'session-env', 'uploads'];
/** Personal customisations. Linked only when they exist in the main folder. */
export const CONFIG_DIRS = ['agents', 'commands', 'rules', 'output-styles', 'workflows', 'themes', 'agent-memory'];
/** Copied once, not linked: Windows needs admin rights or Developer Mode to link single files. */
export const COPIED_FILES = ['settings.json', 'CLAUDE.md', 'keybindings.json'];
/** Variables that make Claude Code ignore the signed-in account. */
export const OVERRIDE_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
];
const DEFAULT_RETENTION_DAYS = 30;

export interface Account {
  id: string;
  /** The account's email, kept up to date by syncNames(). */
  name: string;
  shared: boolean; dir?: string;
  /** A name chosen in an older version. Still accepted by keybindings. */
  alias?: string;
}
export interface Identity { signedIn: boolean; email?: string; person?: string; plan?: string }
export interface Store {
  version: 1;
  mainName: string;
  defaultAccount: string;
  accounts: Account[];
  /** workspace key -> account id */
  windows: Record<string, string>;
  /** workspace key -> the only account allowed there */
  locks: Record<string, string>;
  /** "workspace key|account id" pairs the user already agreed to */
  approved: string[];
  /** The main folder all links point to. Recorded so a window with a different environment cannot repoint them. */
  mainDir?: string;
}
export interface Lock { key: string; id: string; account?: Account }

const ID = /^[a-z0-9][a-z0-9-]*$/;
const NOTE = `These folders belong to the Claude Switch extension for VS Code.

Each folder holds one Claude account's sign-in and settings. Folders inside it such as
"projects" can be links to your main Claude folder, where all shared chats are kept.
A tool that follows links could delete those shared chats.

To delete an account safely, use "Claude Switch: Remove Account" in VS Code.
Accounts that keep their chats separate have their only copy of those chats in here.
`;
const isWin = process.platform === 'win32';

export function samePath(a: string, b: string): boolean { return pathKey(a) === pathKey(b); }

export function pathKey(p: string): string {
  let r = path.resolve(p);
  if (r.length > path.parse(r).root.length) { r = r.replace(/[\\/]+$/, ''); }
  return isWin ? r.toLowerCase() : r;
}

export function isInside(child: string, parent: string): boolean {
  const c = pathKey(child), p = pathKey(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function lstat(p: string): fs.Stats | undefined {
  try { return fs.lstatSync(p); } catch (e: any) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') { return undefined; } throw e; }
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function sleep(ms: number) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function realOf(p: string): string | undefined {
  try { return fs.realpathSync.native(p); } catch { return undefined; }
}

/** Same folder even through links, short names or mapped drives. */
function sameDir(a: string, b: string): boolean {
  if (samePath(a, b)) { return true; }
  const x = realOf(a), y = realOf(b);
  if (!x || !y) { return false; }
  if (samePath(x, y)) { return true; }
  try {
    const p = fs.statSync(x, { bigint: true }), q = fs.statSync(y, { bigint: true });
    return p.ino !== 0n && p.ino === q.ino && p.dev === q.dev;
  } catch { return false; }
}

const HELD = ['EPERM', 'EACCES', 'EBUSY'];

/** Write to a temp file then rename. Retries because antivirus can hold files briefly on Windows. */
export function writeAtomic(file: string, text: string) {
  // Keep a linked settings file linked, and keep its permissions.
  const to = lstat(file)?.isSymbolicLink() ? realOf(file) ?? file : file;
  replaceFile(to, tmp => fs.writeFileSync(tmp, text, { mode: lstat(to)?.mode ?? 0o600 }));
}

/** The old file stays complete until the new one is fully written. */
function replaceFile(file: string, write: (tmp: string) => void) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    write(tmp);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; }
      catch (e: any) {
        if (i >= 10 || !HELD.includes(e.code)) { throw e; }
        sleep(30);
      }
    }
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* */ } throw e; }
}

export interface LinkReport { linked: string[]; conflicts: string[]; errors: string[] }
export interface MergeReport { backup?: string; copied: number; same: number; keptMain: string[]; errors: string[] }
export interface LiveSession {
  pid: number; sessionId: string; cwd: string; status: string; startedAt: number; updatedAt: number; accountId: string;
}

export class Core {
  readonly root: string;
  readonly base: string;
  /** True when the user had CLAUDE_CONFIG_DIR set before this extension existed. */
  readonly customBase: boolean;
  /** Set when CLAUDE_CONFIG_DIR names a folder other than the one the accounts already share. */
  readonly ignoredBase?: string;
  /** Set when the account list was damaged and an older or rebuilt copy is in use. */
  storeTrouble?: 'backup' | 'rebuilt';
  private readonly storeFile: string;
  private identityCache = new Map<string, { mtime: number; who: Omit<Identity, 'signedIn'> }>();

  constructor(readonly home: string = os.homedir(), readonly inherited?: string) {
    this.root = path.join(home, '.claude-accounts');
    this.storeFile = path.join(this.root, 'accounts.json');
    const std = path.join(home, '.claude');
    // A window launched from another account's terminal inherits that account's folder. That is not the user's main folder.
    const s = this.readStore();
    const ours = !inherited || !path.isAbsolute(inherited) || isInside(inherited, this.root) ||
      s.accounts.some(a => a.dir && sameDir(a.dir, inherited));
    const found = ours ? std : path.resolve(inherited!);
    const saved = s.accounts.length ? s.mainDir ?? this.linkedBase(s) : undefined;
    this.base = saved && fs.existsSync(saved) ? path.resolve(saved) : found;
    this.customBase = !samePath(this.base, std);
    if (!ours && !sameDir(this.base, found)) { this.ignoredBase = found; }
  }

  /** Lists saved before mainDir existed: the links themselves say where the main folder is. */
  private linkedBase(s: Store): string | undefined {
    for (const a of s.accounts) {
      if (!a.shared) { continue; }
      try {
        const t = path.resolve(fs.readlinkSync(path.join(this.dirOf(a), 'projects')).replace(/^\\\\\?\\/, ''));
        if (path.basename(t) === 'projects') { return path.dirname(t); }
      } catch { /* not linked */ }
    }
    return undefined;
  }

  // ---------- saved choices ----------

  private empty(): Store {
    return { version: 1, mainName: 'Main account', defaultAccount: MAIN, accounts: [], windows: {}, locks: {}, approved: [] };
  }

  /** 'missing', 'bad' (damaged) or 'held' (another program has it open) when it cannot be used. */
  private loadStore(file: string): Store | 'missing' | 'bad' | 'held' {
    let j: any;
    for (let i = 0; ; i++) {
      try { j = readJson(file); break; }
      catch (e: any) {
        if (e.code === 'ENOENT') { return 'missing'; }
        if (!e.code) { return 'bad'; }
        if (i >= 10) { return 'held'; }
        sleep(30);
      }
    }
    if (!j || typeof j !== 'object' || !Array.isArray(j.accounts)) { return 'bad'; }
    const map = (m: any): Record<string, string> =>
      Object.fromEntries(Object.entries(m && typeof m === 'object' && !Array.isArray(m) ? m : {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    const e = this.empty(), seen = new Set<string>();
    return {
      ...j, version: 1,
      mainName: typeof j.mainName === 'string' && j.mainName.trim() ? j.mainName : e.mainName,
      defaultAccount: typeof j.defaultAccount === 'string' ? j.defaultAccount : MAIN,
      mainDir: typeof j.mainDir === 'string' && path.isAbsolute(j.mainDir) ? j.mainDir : undefined,
      windows: map(j.windows), locks: map(j.locks),
      approved: Array.isArray(j.approved) ? j.approved.filter((x: any) => typeof x === 'string') : [],
      accounts: j.accounts.filter((a: any) => {
        const good = a && typeof a.id === 'string' && ID.test(a.id) && a.id !== MAIN && !seen.has(a.id) && typeof a.name === 'string' &&
          (a.dir === undefined || (typeof a.dir === 'string' && path.isAbsolute(a.dir)));
        if (good) { seen.add(a.id); }
        return good;
      }).map((a: any) => ({ ...a, shared: a.shared === true })),
    };
  }

  readStore(): Store {
    const a = this.loadStore(this.storeFile);
    if (typeof a === 'object') { return a; }
    const b = this.loadStore(this.storeFile + '.bak');
    if (typeof b === 'object') { this.storeTrouble ??= 'backup'; return b; }
    const s = this.recover();
    if (s.accounts.length || a !== 'missing') { this.storeTrouble = 'rebuilt'; }
    return s;
  }

  /** No readable copy: rebuild the list from the folders on disk so no account is lost. */
  private recover(): Store {
    const s = this.empty();
    let names: string[] = [];
    try { names = fs.readdirSync(this.root); } catch { /* first use */ }
    for (const n of names) {
      const dir = path.join(this.root, n);
      if (ID.test(n) && n !== MAIN && !n.startsWith('tmp-') && lstat(dir)?.isDirectory()) {
        s.accounts.push({ id: n, name: n, shared: !!lstat(path.join(dir, 'projects'))?.isSymbolicLink() });
      }
    }
    return s;
  }

  updateStore(fn: (s: Store) => void): Store {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const lock = path.join(this.root, 'accounts.lock');
    const start = Date.now();
    // Waiting blocks every extension in the window, Claude Code included, so give up early.
    for (;;) {
      try { fs.mkdirSync(lock); break; }
      catch (e: any) {
        if (e.code !== 'EEXIST' && !HELD.includes(e.code)) { throw e; }
        const st = lstat(lock);
        if (st && Date.now() - st.mtimeMs > 5000) { try { fs.rmdirSync(lock); } catch { /* */ } }
        if (!st && Date.now() - start > 1000) { throw new Error(`Could not save: no permission to write in ${this.root}.`); }
        if (Date.now() - start > 6000) { throw new Error(`Could not save: ${lock} is stuck. Delete that folder and try again.`); }
        sleep(25);
      }
    }
    try {
      const now = this.loadStore(this.storeFile);
      // Saving on top of an older copy would silently undo other windows' choices.
      if (now === 'held') { throw new Error(`Could not save: another program is using ${this.storeFile}. Try again.`); }
      const s = typeof now === 'object' ? now : this.readStore();
      fn(s);
      if (!s.accounts.length) { delete s.mainDir; }
      else if (!s.mainDir || !fs.existsSync(s.mainDir)) { s.mainDir = this.base; }
      if (now === 'bad') { fs.copyFileSync(this.storeFile, `${this.storeFile}.damaged-${Date.now()}`); }
      if (typeof now === 'object') { replaceFile(this.storeFile + '.bak', tmp => fs.copyFileSync(this.storeFile, tmp)); }
      writeAtomic(this.storeFile, JSON.stringify(s, null, 2));
      this.leaveNote();
      return s;
    } finally { try { fs.rmdirSync(lock); } catch { /* */ } }
  }

  private leaveNote() {
    try { fs.writeFileSync(path.join(this.root, 'READ ME BEFORE DELETING.txt'), NOTE, { flag: 'wx' }); } catch { /* already there */ }
  }

  // ---------- accounts ----------

  mainAccount(s = this.readStore()): Account { return { id: MAIN, name: s.mainName, shared: true }; }
  all(s = this.readStore()): Account[] { return [this.mainAccount(s), ...s.accounts]; }
  find(id: string | undefined, s = this.readStore()): Account | undefined { return this.all(s).find(a => a.id === id); }
  dirOf(a: Account): string { return a.id === MAIN ? this.base : a.dir ? path.resolve(a.dir) : path.join(this.root, a.id); }

  /** Lock first, then the remembered choice, then the default. */
  accountFor(key: string, s = this.readStore(), folders: string[] = []): Account {
    return this.locksFor(key, s, folders).find(l => l.account)?.account ?? this.find(s.windows[key], s) ??
      this.find(s.windows[folders[0]], s) ?? this.find(s.defaultAccount, s) ?? this.mainAccount(s);
  }

  /** A lock also covers subfolders, and workspaces that contain the locked folder. */
  locksFor(key: string, s = this.readStore(), folders: string[] = []): Lock[] {
    const out: Lock[] = [], seen = new Set<string>();
    for (const start of [key, ...folders]) {
      for (let k = start; ; k = path.dirname(k)) {
        if (s.locks[k] && !seen.has(k)) { seen.add(k); out.push({ key: k, id: s.locks[k], account: this.find(s.locks[k], s) }); }
        if (path.dirname(k) === k || !path.isAbsolute(k)) { break; }
      }
    }
    return out;
  }

  /** The value CLAUDE_CONFIG_DIR must have. undefined = must not be set. */
  envFor(a: Account): string | undefined {
    if (a.id !== MAIN) { return this.dirOf(a); }
    return this.customBase ? this.base : undefined;
  }

  makeId(name: string, s: Store): string {
    let id = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
    if (!id || id === MAIN || /^(con|prn|aux|nul|com\d|lpt\d|tmp)(-|$)/.test(id)) { id = id ? `account-${id}` : 'account'; }
    let out = id;
    for (let n = 2; s.accounts.some(a => a.id === out) || fs.existsSync(path.join(this.root, out)); n++) { out = `${id}-${n}`; }
    return out;
  }

  /** An account that was added but never signed in, so adding again does not pile up empty ones. */
  unused(shared: boolean, s = this.readStore()): Account | undefined {
    return s.accounts.find(a => !a.dir && a.name === NEW_NAME && a.shared === shared && !this.identity(a).signedIn && !this.ownHistory(a).length && !this.windowsUsing(a.id).length);
  }

  /** Names follow the sign-in. Returns true when something changed. */
  syncNames(s = this.readStore()): boolean {
    const emails = new Map<string, string>();
    for (const a of this.all(s)) { const e = this.identity(a).email; if (e && e !== a.name) { emails.set(a.id, e); } }
    if (!emails.size) { return false; }
    this.updateStore(x => {
      x.mainName = emails.get(MAIN) ?? x.mainName;
      for (const a of x.accounts) {
        const e = emails.get(a.id);
        if (!e) { continue; }
        if (a.name !== NEW_NAME && !a.name.includes('@')) { a.alias ??= a.name; }
        a.name = e;
      }
    });
    return true;
  }

  addAccount(opts: { shared: boolean; existingDir?: string; id?: string }): { account: Account; merge: MergeReport } {
    const existing = opts.existingDir && path.resolve(opts.existingDir);
    const s0 = this.readStore();
    if (existing) {
      if (!fs.existsSync(existing)) { throw new Error(`Folder not found: ${existing}`); }
      const real = realOf(existing) ?? existing, main = realOf(this.base) ?? this.base;
      if (sameDir(existing, this.base) || isInside(real, main) || isInside(main, real)) { throw new Error('That is your main Claude folder. Pick a different one.'); }
      if (sameDir(existing, this.home)) { throw new Error('That is your home folder. Pick a Claude folder.'); }
      if (s0.accounts.some(a => sameDir(this.dirOf(a), existing))) { throw new Error('That folder is already an account.'); }
      if (isInside(realOf(this.root) ?? this.root, real)) { throw new Error('Pick a single account folder, not the folder that holds all of them.'); }
      if (s0.accounts.some(a => { const d = realOf(this.dirOf(a)); return d && (isInside(real, d) || isInside(d, real)); })) { throw new Error('That folder overlaps another account.'); }
    }
    // Build on disk first. Only then record it, so a failure never leaves a half-made account in the list.
    // A folder left behind by "Remove from List" gets its old place back.
    const back = existing && samePath(path.dirname(existing), this.root) && ID.test(path.basename(existing)) && path.basename(existing) !== MAIN;
    const account: Account = {
      id: back ? path.basename(existing) : this.makeId(opts.id ?? 'account', s0), name: NEW_NAME, shared: opts.shared, ...(existing && !back ? { dir: existing } : {}),
    };
    const dir = this.dirOf(account);
    this.updateStore(() => { /* the list must exist before the folder, or a rebuild would count the folder twice */ });
    // Not recursive: if another window just took this folder, stop instead of sharing it.
    if (!existing) { fs.mkdirSync(dir, { mode: 0o700 }); }
    try {
      let merge: MergeReport = { copied: 0, same: 0, keptMain: [], errors: [] };
      if (opts.shared) {
        merge = this.mergeAndLink(account);
        if (merge.errors.length) { throw new Error(merge.errors.join('\n')); }
      }
      if (!existing) { this.copySettings(account); }
      this.syncRetention(account);
      this.updateStore(s => {
        if (s.accounts.some(a => a.id === account.id)) { throw new Error('Another window just added that account.'); }
        s.accounts.push(account);
      });
      this.syncNames();
      return { account: this.find(account.id) ?? account, merge };
    } catch (e) {
      if (!existing) { try { this.deleteTree(dir); } catch { /* only links and copied settings */ } }
      throw e;
    }
  }

  /**
   * Never touches shared history: links are detached before anything is deleted.
   * Returns the folder that is left if some of it could not be deleted.
   */
  removeAccount(id: string, deleteFolder: boolean): string | undefined {
    const a = this.find(id);
    if (!a || a.id === MAIN) { throw new Error('That account cannot be removed.'); }
    this.mustBeUnused(a);
    let gone: string | undefined;
    const dir = this.dirOf(a);
    if (deleteFolder && !a.dir && lstat(dir)) {
      if (!isInside(dir, this.root) || samePath(dir, this.root)) { throw new Error('Refusing to delete outside the accounts folder.'); }
      // Moving is all or nothing. If any file is in use it fails here, before anything is lost.
      gone = path.join(this.root, `.removed-${id}-${Date.now()}`);
      try { fs.renameSync(dir, gone); }
      catch (e: any) { throw new Error(`${a.name} is still in use (${e.code ?? e.message}). Close its windows and terminals, then try again. Nothing was deleted.`); }
    }
    try {
      this.updateStore(s => {
        s.accounts = s.accounts.filter(x => x.id !== id);
        for (const m of [s.windows, s.locks]) { for (const k of Object.keys(m)) { if (m[k] === id) { delete m[k]; } } }
        if (s.defaultAccount === id) { s.defaultAccount = MAIN; }
        s.approved = s.approved.filter(x => !x.endsWith('|' + id));
      });
    } catch (e) { if (gone) { fs.renameSync(gone, dir); } throw e; }
    if (gone) { try { this.deleteTree(gone); } catch { return gone; } }
    return undefined;
  }

  private mustBeUnused(a: Account) {
    if (this.liveSessions([a]).length) { throw new Error(`${a.name} still has a chat running. Close it first.`); }
    const w = this.windowsUsing(a.id);
    if (w.length) { throw new Error(`${a.name} is open in another VS Code window (${w.map(x => x.key).join(', ')}). Close or switch that window first.`); }
  }

  private deleteTree(dir: string) {
    if (lstat(dir)?.isSymbolicLink()) { removeLink(dir); return; }
    this.detachLinks(dir, () => true);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /** Removes links at any depth, without ever going through one. */
  private detachLinks(dir: string, which: (p: string) => boolean, depth = Infinity) {
    if (!lstat(dir)?.isDirectory()) { return; }
    for (const e of fs.readdirSync(dir)) {
      const p = path.join(dir, e), st = lstat(p);
      if (st?.isSymbolicLink()) { if (which(p)) { removeLink(p); } }
      else if (st?.isDirectory() && depth > 1) { this.detachLinks(p, which, depth - 1); }
    }
  }

  /** Chats that exist only in this account's folder: not shared yet, or kept as a backup by a merge. */
  ownHistory(a: Account): string[] {
    let names: string[] = [];
    try { names = fs.readdirSync(this.dirOf(a)); } catch { return []; }
    return names.filter(n => {
      if (!HISTORY_DIRS.includes(n) && !n.startsWith('history-backup-')) { return false; }
      const p = path.join(this.dirOf(a), n);
      return !!lstat(p)?.isDirectory() && fs.readdirSync(p).length > 0;
    });
  }

  /**
   * After uninstall: take away the links into the main folder, so deleting what is left can never reach shared chats.
   * Sign-ins, settings and separate chats stay. Installing again puts the links back.
   */
  detachAll(): string[] {
    const done: string[] = [];
    const s = this.readStore();
    for (const a of s.accounts) {
      if (this.liveSessions([a]).length || this.windowsUsing(a.id).length) { continue; }
      const toMain = (p: string) => {
        try { return isInside(fs.readlinkSync(p).replace(/^\\\\\?\\/, ''), this.base); } catch { return false; }
      };
      try {
        this.detachLinks(this.dirOf(a), toMain, 1);
        this.detachLinks(path.join(this.dirOf(a), 'skills'), toMain, 1);
        done.push(a.id);
      } catch { /* leave the rest */ }
    }
    return done;
  }

  // ---------- open windows ----------

  private get windowDir() { return path.join(this.root, '.windows'); }

  /** Lets other windows see that this one uses the account, even when no chat is running. Call it regularly. */
  markWindow(accountId: string, key: string) {
    if (!fs.existsSync(this.root)) { return; }
    fs.mkdirSync(this.windowDir, { recursive: true });
    fs.writeFileSync(path.join(this.windowDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, accountId, key }));
  }

  /** True when no mark is needed yet, or it is there. */
  isMarked(): boolean { return !fs.existsSync(this.root) || fs.existsSync(path.join(this.windowDir, `${process.pid}.json`)); }

  unmarkWindow() { try { fs.unlinkSync(path.join(this.windowDir, `${process.pid}.json`)); } catch { /* */ } }

  /** Other windows using this account. */
  windowsUsing(accountId: string): { pid: number; key: string }[] {
    let names: string[] = [];
    try { names = fs.readdirSync(this.windowDir); } catch { return []; }
    const out: { pid: number; key: string }[] = [];
    for (const n of names) {
      const f = path.join(this.windowDir, n);
      try {
        const pid = parseInt(n, 10);
        if (pid === process.pid) { continue; }
        // Process ids are reused, so a file that is no longer refreshed does not count.
        if (!alive(pid) || Date.now() - fs.statSync(f).mtimeMs > 120_000) { fs.unlinkSync(f); continue; }
        const j = readJson(f);
        if (j.accountId === accountId) { out.push({ pid, key: String(j.key) }); }
      } catch { /* being written or removed */ }
    }
    return out;
  }

  // ---------- links ----------

  isLinkedTo(link: string, target: string): boolean {
    if (!lstat(link)?.isSymbolicLink()) { return false; }
    try { return samePath(fs.realpathSync.native(link), fs.realpathSync.native(target)); } catch { return false; }
  }

  private link(target: string, at: string) { fs.symlinkSync(target, at, isWin ? 'junction' : 'dir'); }

  /** Creates missing links. Folders with real content are reported, never touched. */
  ensureLinks(a: Account): LinkReport {
    const r: LinkReport = { linked: [], conflicts: [], errors: [] };
    if (a.id === MAIN) { return r; }
    const dir = this.dirOf(a);
    // An imported folder can be on a drive that is not connected. Never create a stand-in for it.
    if (a.dir && !fs.existsSync(dir)) { r.errors.push(`folder not found: ${dir}`); return r; }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!a.shared) { return r; }
    const one = (name: string, history: boolean) => {
      const target = path.join(this.base, name), at = path.join(dir, name);
      try {
        if (history) { fs.mkdirSync(target, { recursive: true }); }
        if (this.isLinkedTo(at, target)) { return; }
        const inside = realOf(target);
        if (inside && isInside(inside, realOf(dir) ?? dir)) { throw new Error('your main Claude folder keeps this inside the account folder, so it cannot be linked'); }
        const st = lstat(at);
        // A link to some other existing folder was made by someone on purpose, and may lead to chats.
        if (st?.isSymbolicLink()) { if (fs.existsSync(at)) { if (history) { r.conflicts.push(name); } return; } removeLink(at); }
        else if (st?.isDirectory()) {
          if (fs.readdirSync(at).length) { if (history) { r.conflicts.push(name); } return; }
          fs.rmdirSync(at);
        } else if (st) { if (history) { r.conflicts.push(name); } return; }
        try { this.link(target, at); }
        catch (e: any) { if (e.code === 'EEXIST' && this.isLinkedTo(at, target)) { return; } throw e; } // another window was faster
        r.linked.push(name);
      } catch (e: any) { r.errors.push(`${name}: ${e.message}`); }
    };
    for (const n of HISTORY_DIRS) { one(n, true); }
    for (const n of CONFIG_DIRS) { if (lstat(path.join(this.base, n))) { one(n, false); } }
    // Skills are linked one by one: "synced" belongs to each claude.ai account.
    const skills = path.join(this.base, 'skills');
    try {
      const own = path.join(dir, 'skills');
      if (lstat(own)?.isDirectory()) {
        for (const e of fs.readdirSync(own)) {
          const p = path.join(own, e);
          if (lstat(p)?.isSymbolicLink() && !fs.existsSync(p)) { removeLink(p); }
        }
      }
      if (fs.existsSync(skills)) {
        fs.mkdirSync(own, { recursive: true });
        for (const e of fs.readdirSync(skills)) {
          if (e === 'synced' || e.startsWith('.') || !isDir(path.join(skills, e))) { continue; }
          one(path.join('skills', e), false);
        }
      }
    } catch (e: any) { r.errors.push(`skills: ${e.message}`); }
    return r;
  }

  /** Copies an account's own history into the shared store, keeps the original as a backup, then links. */
  mergeAndLink(a: Account): MergeReport {
    const rep: MergeReport = { copied: 0, same: 0, keptMain: [], errors: [] };
    const dir = this.dirOf(a);
    if (this.liveSessions([a]).length) { rep.errors.push(`${a.name} has a chat running. Close it, then try again.`); return rep; }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const first = this.ensureLinks(a);
    if (first.errors.length) { rep.errors.push(...first.errors); return rep; }
    const running = new Set(this.liveSessions().map(x => x.sessionId));
    for (const name of first.conflicts) {
      const at = path.join(dir, name), target = path.join(this.base, name), backup = path.join(dir, `history-backup-${stamp}`);
      const wasLink = !!lstat(at)?.isSymbolicLink(), before = rep.errors.length;
      // Copy first. Until everything is safely in the shared store, the account keeps working as it was.
      if (isDir(at)) { this.mergeTree(wasLink ? realOf(at) ?? at : at, target, name, rep, running); }
      if (rep.errors.length > before) { continue; }
      const moved = path.join(backup, name);
      try {
        if (wasLink) {
          const old = fs.readlinkSync(at);
          removeLink(at);
          try { this.link(target, at); } catch (e) { this.link(old, at); throw e; }
        } else {
          fs.mkdirSync(backup, { recursive: true });
          fs.renameSync(at, moved);
          try { this.link(target, at); } catch (e) { fs.renameSync(moved, at); throw e; }
          rep.backup = backup;
        }
      } catch (e: any) {
        rep.errors.push(`${name}: could not link it (${e.code ?? e.message}). Close every window that uses this account and try again.`);
      }
    }
    if (rep.errors.length) { return rep; }
    const second = this.ensureLinks(a);
    rep.errors.push(...second.errors);
    return rep;
  }

  private mergeTree(from: string, to: string, rel: string, rep: MergeReport, running: Set<string>) {
    let st: fs.Stats | undefined;
    try {
      st = lstat(from);
      if (!st || st.isSymbolicLink()) { return; }
      const dst = lstat(to);
      if (st.isDirectory()) {
        if (dst && !dst.isDirectory()) { rep.keptMain.push(rel); return; }
        fs.mkdirSync(to, { recursive: true });
        for (const e of fs.readdirSync(from)) { this.mergeTree(path.join(from, e), path.join(to, e), path.join(rel, e), rep, running); }
        return;
      }
      if (!st.isFile()) { return; }
      const put = () => {
        replaceFile(to, tmp => { fs.copyFileSync(from, tmp); fs.utimesSync(tmp, st!.atime, st!.mtime); });
        rep.copied++;
      };
      if (!dst) { put(); return; }
      if (!dst.isFile()) { rep.keptMain.push(rel); return; }
      const x = fs.readFileSync(from), y = fs.readFileSync(to);
      if (x.equals(y)) { rep.same++; return; }
      // Transcripts only grow, so if one is the start of the other, the longer one is the newer copy.
      if (from.endsWith('.jsonl')) {
        if (x.length > y.length && !running.has(path.basename(to, '.jsonl')) && x.subarray(0, y.length).equals(y)) { put(); return; }
        if (y.length > x.length && y.subarray(0, x.length).equals(x)) { rep.same++; return; }
      }
      rep.keptMain.push(rel);
    } catch (e: any) { rep.errors.push(`${rel}: ${e.message}`); }
  }

  /** Proves on this very disk that links work and that removing one leaves the target alone. */
  selfTest(): string | undefined {
    fs.mkdirSync(this.root, { recursive: true });
    const t = fs.mkdtempSync(path.join(this.root, 'tmp-'));
    try {
      const real = path.join(t, 'real'), link = path.join(t, 'link');
      fs.mkdirSync(real);
      this.link(real, link);
      fs.writeFileSync(path.join(link, 'a.txt'), 'ok');
      fs.appendFileSync(path.join(real, 'a.txt'), '!');
      if (fs.readFileSync(path.join(link, 'a.txt'), 'utf8') !== 'ok!') { return 'A file written through the link did not reach the shared folder.'; }
      if (!this.isLinkedTo(link, real)) { return 'The link was created but could not be recognised.'; }
      removeLink(link);
      if (!fs.existsSync(path.join(real, 'a.txt'))) { return 'Removing the link also removed the shared file.'; }
      return undefined;
    } catch (e: any) { return e.message; }
    finally { try { fs.rmSync(t, { recursive: true, force: true }); } catch { /* */ } }
  }

  // ---------- settings ----------

  /** Copies personal settings from the main folder, leaving out anything that forces a particular login. */
  copySettings(a: Account, overwrite = false): string[] {
    const done: string[] = [];
    for (const f of COPIED_FILES) {
      const from = path.join(this.base, f), to = path.join(this.dirOf(a), f);
      if (!fs.existsSync(from) || (fs.existsSync(to) && !overwrite)) { continue; }
      if (fs.existsSync(to)) { fs.copyFileSync(to, `${to}.before-copy-${new Date().toISOString().replace(/[:.]/g, '-')}`); }
      if (f === 'settings.json') {
        let j: any;
        try { j = readJson(from); } catch { continue; }
        for (const k of ['apiKeyHelper', 'forceLoginOrgUUID', 'forceLoginMethod']) { delete j[k]; }
        if (j.env && typeof j.env === 'object') {
          for (const k of [...OVERRIDE_VARS, 'CLAUDE_CONFIG_DIR']) { delete j.env[k]; }
          if (!Object.keys(j.env).length) { delete j.env; }
        }
        writeAtomic(to, JSON.stringify(j, null, 2) + '\n');
      } else { fs.copyFileSync(from, to); }
      done.push(f);
    }
    return done;
  }

  settingsOf(a: Account): { value: any; error?: string } {
    const f = path.join(this.dirOf(a), 'settings.json');
    if (!fs.existsSync(f)) { return { value: {} }; }
    try { const v = readJson(f); return { value: v && typeof v === 'object' ? v : {} }; }
    catch (e: any) { return { value: {}, error: e.message }; }
  }

  retention(a: Account): number {
    const v = this.settingsOf(a).value.cleanupPeriodDays;
    return typeof v === 'number' && v >= 0 ? v : DEFAULT_RETENTION_DAYS;
  }

  /** History is shared, so an account with a shorter clean-up period would delete everyone's old chats. */
  syncRetention(a: Account): boolean {
    if (a.id === MAIN || !a.shared) { return false; }
    const want = this.retention(this.mainAccount());
    const s = this.settingsOf(a);
    if (s.error || this.settingsOf(this.mainAccount()).error || this.retention(a) >= want) { return false; }
    writeAtomic(path.join(this.dirOf(a), 'settings.json'), JSON.stringify({ ...s.value, cleanupPeriodDays: want }, null, 2) + '\n');
    return true;
  }

  /** True when a damaged settings file could make Claude Code clean up shared chats sooner than the main account does. */
  retentionAtRisk(a: Account): boolean {
    return a.id !== MAIN && a.shared && !!this.settingsOf(a).error && this.retention(this.mainAccount()) > DEFAULT_RETENTION_DAYS;
  }

  /** Names of settings that would make Claude Code ignore this account's login. */
  overrides(a: Account): string[] {
    return this.overridesIn(this.settingsOf(a).value);
  }

  /** The same for a project's own .claude settings, which win over the account's. */
  projectOverrides(folder: string): string[] {
    return ['settings.json', 'settings.local.json'].flatMap(f => {
      try { return this.overridesIn(readJson(path.join(folder, '.claude', f)) ?? {}).map(x => `${f}: ${x}`); } catch { return []; }
    });
  }

  private overridesIn(v: any): string[] {
    const out: string[] = [];
    if (v.apiKeyHelper) { out.push('apiKeyHelper'); }
    for (const k of [...OVERRIDE_VARS, 'CLAUDE_CONFIG_DIR']) { if (v.env?.[k]) { out.push(`env.${k}`); } }
    return out;
  }

  // ---------- sign-in state (never reads tokens) ----------

  identity(a: Account): Identity {
    const dir = this.dirOf(a);
    // Claude Code keeps this file beside ~/.claude for the standard folder, and inside every custom folder.
    const file = a.id === MAIN && !this.customBase ? path.join(this.home, '.claude.json') : path.join(dir, '.claude.json');
    let who: Omit<Identity, 'signedIn'> = {};
    try {
      const mtime = fs.statSync(file).mtimeMs, hit = this.identityCache.get(file);
      if (hit && hit.mtime === mtime) { who = hit.who; }
      else {
        const o = readJson(file)?.oauthAccount ?? {};
        const text = (v: any) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
        const email = text(o.emailAddress);
        who = email ? { email, person: text(o.fullName) ?? text(o.displayName), plan: planOf(o) } : {};
        this.identityCache.set(file, { mtime, who });
      }
    } catch { /* missing, or being rewritten right now */ }
    return { signedIn: !!who.email || fs.existsSync(path.join(dir, '.credentials.json')), ...who };
  }

  // ---------- running chats ----------

  liveSessions(accounts = this.all()): LiveSession[] {
    const out: LiveSession[] = [];
    // Files left from before the last restart are stale, and Windows reuses process ids quickly.
    const boot = Date.now() - os.uptime() * 1000 - 5000;
    for (const a of accounts) {
      const d = path.join(this.dirOf(a), 'sessions');
      let names: string[] = [];
      try { names = fs.readdirSync(d).filter(n => /^\d+\.json$/.test(n)); } catch { continue; }
      for (const n of names) {
        try {
          const j = readJson(path.join(d, n));
          if (typeof j.pid !== 'number' || typeof j.sessionId !== 'string' || !alive(j.pid) || (Number(j.startedAt) > 0 && j.startedAt < boot)) { continue; }
          out.push({
            pid: j.pid, sessionId: j.sessionId, cwd: String(j.cwd ?? ''), status: String(j.status ?? 'unknown'),
            startedAt: Number(j.startedAt) || 0, updatedAt: Number(j.updatedAt) || 0, accountId: a.id,
          });
        } catch { /* half-written */ }
      }
    }
    return out;
  }

  busyIn(a: Account, folders: string[]): LiveSession[] {
    return this.liveSessions([a]).filter(s => s.status !== 'idle' && s.status !== 'unknown' && folders.some(f => s.cwd && isInside(s.cwd, f)));
  }

  /** Newest saved chat for a folder. */
  latestChat(a: Account, folder: string): { id: string; when: number } | undefined {
    const dir = this.projectDir(a, folder);
    if (!dir) { return undefined; }
    let best: { id: string; when: number } | undefined;
    let files: string[] = [];
    try { files = fs.readdirSync(dir); } catch { return undefined; }
    for (const f of files) {
      const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(f);
      if (!m) { continue; }
      let when: number;
      try { when = fs.statSync(path.join(dir, f)).mtimeMs; } catch { continue; }
      if (!best || when > best.when) { best = { id: m[1], when }; }
    }
    return best;
  }

  projectDir(a: Account, folder: string): string | undefined {
    const parent = path.join(this.dirOf(a), 'projects');
    const want = projectSlug(folder);
    let names: string[];
    try { names = fs.readdirSync(parent); } catch { return undefined; }
    const eq = (n: string) => (isWin ? n.toLowerCase() : n);
    const hit = want.length <= 200 ? names.find(n => eq(n) === eq(want)) : names.find(n => eq(n).startsWith(eq(want.slice(0, 200)) + '-'));
    return hit && path.join(parent, hit);
  }
}

/** Documented rule: the folder path with every non-alphanumeric character replaced by "-". */
export function projectSlug(folder: string): string { return folder.replace(/[^a-zA-Z0-9]/g, '-'); }

/** Two processes are really writing to one chat when the older one was still active after the newer one started. */
export function conflictingSessions(live: LiveSession[]): LiveSession[][] {
  const by = new Map<string, LiveSession[]>();
  for (const s of live) { by.set(s.sessionId, [...(by.get(s.sessionId) ?? []), s]); }
  return [...by.values()].filter(g => {
    if (g.length < 2) { return false; }
    const sorted = [...g].sort((a, b) => a.startedAt - b.startedAt);
    const newest = sorted[sorted.length - 1];
    return sorted.slice(0, -1).some(o => o.updatedAt > newest.startedAt + 2000);
  });
}

function planOf(o: any): string | undefined {
  const plan = ({ claude_pro: 'Pro', claude_max: 'Max', claude_team: 'Team', claude_enterprise: 'Enterprise', claude_free: 'Free' } as Record<string, string>)[o.organizationType];
  const size = plan === 'Max' && /_(\d+x)$/.exec(String(o.organizationRateLimitTier ?? ''))?.[1];
  return size ? `${plan} ${size}` : plan;
}

function isDir(p: string): boolean { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) { return false; }
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === 'EPERM'; }
}

/** Removes the link itself, never what it points to. */
export function removeLink(p: string) {
  if (!lstat(p)?.isSymbolicLink()) { throw new Error(`Not a link: ${p}`); }
  try { fs.unlinkSync(p); } catch (e: any) { if (!isWin) { throw e; } fs.rmdirSync(p); }
}
