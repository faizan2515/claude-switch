// Failure paths: every test uses its own temporary home folder.
const { test } = require('node:test');
const A = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const { Core, pathKey } = require('../out/core.js');

const mk = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-')); fs.mkdirSync(path.join(h, '.claude')); return h; };
const w = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const r = f => fs.readFileSync(f, 'utf8');
const link = (to, at) => fs.symlinkSync(to, at, 'junction');
const isLink = p => fs.lstatSync(p).isSymbolicLink();
const store = h => path.join(h, '.claude-accounts', 'accounts.json');
const setup = () => {
  const h = mk(), c = new Core(h);
  w(h + '/.claude/projects/p/a.jsonl', 'main');
  const { account } = c.addAccount({id:'Work', shared: true });
  return { h, c, a: account, dir: c.dirOf(account), shared: h + '/.claude/projects/p/a.jsonl' };
};
/** A live process that looks like another VS Code window. */
const otherWindow = (h, accountId, age = 0) => {
  const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
  const f = path.join(h, '.claude-accounts', '.windows', `${p.pid}.json`);
  w(f, JSON.stringify({ pid: p.pid, accountId, key: 'other' }));
  if (age) { const t = Date.now() / 1000 - age; fs.utimesSync(f, t, t); }
  return p;
};

test('uninstall script removes links, keeps chats, sign-in and separate history; reinstall repairs', () => {
  const { h, c, dir, shared, a } = setup();
  w(h + '/.claude/skills/x/SKILL.md', 's'); c.ensureLinks(a);
  w(dir + '/.credentials.json', 'secret');
  const solo = c.dirOf(c.addAccount({id:'Solo', shared: false }).account);
  w(solo + '/projects/p/own.jsonl', 'own');
  const env = { ...process.env, USERPROFILE: h, HOME: h }; delete env.CLAUDE_CONFIG_DIR;
  A.equal(spawnSync(process.execPath, [path.join(__dirname, '../out/uninstall.js')], { env }).status, 0);
  A.ok(!fs.existsSync(dir + '/projects')); A.ok(!fs.existsSync(dir + '/skills/x'));
  A.equal(r(dir + '/.credentials.json'), 'secret'); A.equal(r(solo + '/projects/p/own.jsonl'), 'own'); A.equal(r(shared), 'main');
  A.ok(fs.existsSync(h + '/.claude/skills/x/SKILL.md'));
  const again = new Core(h); again.ensureLinks(again.find(a.id)); A.equal(r(dir + '/projects/p/a.jsonl'), 'main');
});

test('uninstall leaves an account alone while another window uses it', () => {
  const { h, c, a, dir } = setup(); const p = otherWindow(h, a.id);
  try { A.deepEqual(c.detachAll(), []); A.ok(isLink(dir + '/projects')); } finally { p.kill(); }
});

test('an account open in another idle window cannot be removed; a stale mark does not block', async () => {
  const { h, c, a, dir } = setup(); let p = otherWindow(h, a.id);
  try { A.throws(() => c.removeAccount(a.id, true), /another VS Code window/); A.ok(fs.existsSync(dir)); } finally {
    // Outside Windows a killed child still counts as running until Node has handled its exit.
    const gone = once(p, 'exit'); p.kill(); await gone;
  }
  p = otherWindow(h, a.id, 600);
  try { c.removeAccount(a.id, true); A.ok(!fs.existsSync(dir)); } finally { p.kill(); }
});

test('removal is all or nothing when a file is in use', { skip: process.platform !== 'win32' }, () => {
  const { c, a, dir, shared } = setup(); w(dir + '/.credentials.json', 'x');
  const cwd = process.cwd(); fs.mkdirSync(dir + '/busy'); process.chdir(dir + '/busy');
  try { A.throws(() => c.removeAccount(a.id, true), /Nothing was deleted/); } finally { process.chdir(cwd); }
  A.ok(fs.existsSync(dir + '/.credentials.json')); A.ok(isLink(dir + '/projects')); A.ok(c.find(a.id)); A.equal(r(shared), 'main');
});

test('deep links inside a deleted account are never followed', () => {
  const { h, c, a, dir } = setup(); w(h + '/precious/f', '1'); fs.mkdirSync(dir + '/plugins/x', { recursive: true }); link(h + '/precious', dir + '/plugins/x/l');
  c.removeAccount(a.id, true); A.equal(r(h + '/precious/f'), '1');
});

test('unshared chats and merge backups are reported before deletion', () => {
  const { c, a, dir } = setup(); A.deepEqual(c.ownHistory(a), []);
  w(dir + '/history-backup-1/projects/x', '1'); A.deepEqual(c.ownHistory(a), ['history-backup-1']);
});

test('a window with a different CLAUDE_CONFIG_DIR cannot repoint shared links', () => {
  const { h, a, dir } = setup(); fs.mkdirSync(h + '/elsewhere');
  const c2 = new Core(h, path.join(h, 'elsewhere'));
  A.equal(c2.base, path.join(h, '.claude')); A.ok(c2.ignoredBase); A.equal(c2.envFor(c2.mainAccount()), undefined);
  c2.ensureLinks(a); A.equal(r(dir + '/projects/p/a.jsonl'), 'main');
});

test('lists from version 1.0 find the main folder through the links', () => {
  const h = mk(), mine = path.join(h, 'mine'); fs.mkdirSync(mine); new Core(h, mine).addAccount({id:'W', shared: true });
  const j = JSON.parse(r(store(h))); A.equal(j.mainDir, mine); delete j.mainDir; w(store(h), JSON.stringify(j));
  A.equal(new Core(h).base, mine);
});

test('a link someone made to another folder is not dropped, and merges on request', () => {
  const { h, c, a, dir } = setup(); fs.unlinkSync(dir + '/projects'); w(h + '/disk/p/b.jsonl', 'b'); link(h + '/disk', dir + '/projects');
  A.deepEqual(c.ensureLinks(a).conflicts, ['projects']); A.equal(r(dir + '/projects/p/b.jsonl'), 'b');
  A.deepEqual(c.mergeAndLink(a).errors, []); A.equal(r(h + '/.claude/projects/p/b.jsonl'), 'b'); A.equal(r(h + '/disk/p/b.jsonl'), 'b');
});

test('importing the main folder in disguise, home, or an overlapping folder is refused', () => {
  const { h, c, dir, shared } = setup(); link(h + '/.claude', h + '/alias');
  for (const d of [h + '/alias', h, h + '/.claude', h + '/.claude-accounts', dir, dir + '/projects', h + '/nope']) {
    A.throws(() => c.addAccount({id:'X', shared: true, existingDir: d }), undefined, d);
  }
  A.equal(r(shared), 'main'); A.equal(c.all().length, 2);
});

test('main history stored inside an imported folder is never moved', () => {
  const h = mk(), c = new Core(h), o = h + '/old'; w(o + '/projects/p/a.jsonl', 'x'); link(o + '/projects', h + '/.claude/projects');
  A.throws(() => c.addAccount({id:'Old', shared: true, existingDir: o }), /inside the account folder/); A.equal(r(h + '/.claude/projects/p/a.jsonl'), 'x');
});

test('a failed merge leaves the account working and unmoved', () => {
  const { h, c, a, dir } = setup(); fs.unlinkSync(dir + '/projects'); w(dir + '/projects/p/b.jsonl', 'b');
  const real = fs.copyFileSync; fs.copyFileSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  let m; try { m = c.mergeAndLink(a); } finally { fs.copyFileSync = real; }
  A.ok(m.errors.length); A.equal(r(dir + '/projects/p/b.jsonl'), 'b'); A.ok(!isLink(dir + '/projects'));
  A.ok(!fs.readdirSync(h + '/.claude/projects/p').some(n => n.endsWith('.tmp')));
  A.deepEqual(c.mergeAndLink(a).errors, []); A.equal(r(h + '/.claude/projects/p/b.jsonl'), 'b');
});

test('if linking fails the moved chats are put back', () => {
  const { c, a, dir } = setup(); fs.unlinkSync(dir + '/projects'); w(dir + '/projects/p/b.jsonl', 'b');
  const real = fs.symlinkSync; fs.symlinkSync = () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); };
  let m; try { m = c.mergeAndLink(a); } finally { fs.symlinkSync = real; }
  A.ok(m.errors.length); A.equal(r(dir + '/projects/p/b.jsonl'), 'b');
});

test('merge never replaces a chat that is running', () => {
  const { h, c, a, dir } = setup(); fs.unlinkSync(dir + '/projects'); w(h + '/.claude/projects/p/s.jsonl', 'A\n'); w(dir + '/projects/p/s.jsonl', 'A\nB\n');
  w(h + '/.claude/sessions/1.json', JSON.stringify({ pid: process.pid, sessionId: 's', startedAt: Date.now(), cwd: h }));
  A.equal(c.mergeAndLink(a).keptMain.length, 1); A.equal(r(h + '/.claude/projects/p/s.jsonl'), 'A\n');
});

test('a failed add leaves nothing behind', () => {
  const h = mk(), c = new Core(h); const real = fs.symlinkSync; fs.symlinkSync = () => { throw new Error('no links'); };
  try { A.throws(() => c.addAccount({id:'W', shared: true })); } finally { fs.symlinkSync = real; }
  A.ok(!fs.existsSync(h + '/.claude-accounts/w')); A.equal(c.all().length, 1); c.addAccount({id:'W', shared: true });
});

test('locks cover subfolders and workspaces, and beat the saved choice', () => {
  const { h, c, a } = setup(), p = pathKey(h + '/client'), sub = pathKey(h + '/client/web'), ws = pathKey(h + '/x.code-workspace');
  c.updateStore(s => { s.locks[p] = a.id; s.windows[sub] = 'main'; s.windows[ws] = 'main'; });
  A.equal(c.accountFor(sub).id, a.id); A.equal(c.accountFor(ws, undefined, [p]).id, a.id);
  A.equal(c.accountFor(pathKey(h + '/client2')).id, 'main'); A.equal(c.accountFor('(no folder)').id, 'main');
});

test('a list with wrong types still loads', () => {
  const { h, c } = setup();
  w(store(h), JSON.stringify({ accounts: [null, { id: '../x', name: 'n' }, { id: 'ok', name: 'Ok', shared: 'yes' }, { id: 'ok', name: 'Twin' }, { id: 'rel', name: 'R', dir: 'relative' }], windows: null, locks: [1], approved: {}, defaultAccount: 5, mainName: null }));
  A.equal(new Core(h).accountFor('k').id, 'main'); A.deepEqual(c.readStore().accounts.map(x => x.id), ['ok']); c.updateStore(s => { s.windows.k = 'ok'; });
});

test('a damaged list is reported, kept aside and saved over cleanly', () => {
  const { h } = setup(); w(store(h), '{oops'); const c = new Core(h); A.ok(c.storeTrouble);
  c.updateStore(() => {}); JSON.parse(r(store(h))); A.ok(fs.readdirSync(path.dirname(store(h))).some(n => n.includes('.damaged-')));
});

test('a list held by another program is not overwritten with an older copy', () => {
  const { h, c } = setup(); c.updateStore(s => { s.windows.k = 'main'; }); const before = r(store(h));
  const real = fs.readFileSync; fs.readFileSync = (f, ...x) => { if (f === store(h)) { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } return real(f, ...x); };
  try { A.throws(() => c.updateStore(s => { s.windows.z = 'main'; }), /another program/); } finally { fs.readFileSync = real; }
  A.equal(r(store(h)), before);
});

test('six windows saving at once lose nothing', async () => {
  const { h, c } = setup();
  const js = `const{Core}=require(${JSON.stringify(path.join(__dirname, '../out/core.js'))});const c=new Core(process.argv[1]);for(let i=0;i<8;i++){c.updateStore(s=>{s.windows[process.argv[2]+i]='main'});c.ensureLinks(c.find('work'))}`;
  const codes = await Promise.all([...'abcdef'].map(n => new Promise(ok => spawn(process.execPath, ['-e', js, h, n], { stdio: 'inherit' }).on('exit', ok))));
  A.deepEqual(codes, [0, 0, 0, 0, 0, 0]); A.equal(Object.keys(c.readStore().windows).length, 48);
});

test('a missing imported folder is reported, not recreated', () => {
  const h = mk(), c = new Core(h), o = h + '/usb'; w(o + '/.claude.json', '{}'); const { account } = c.addAccount({id:'U', shared: true, existingDir: o });
  fs.renameSync(o, o + '-gone'); A.match(c.ensureLinks(account).errors[0], /not found/); A.ok(!fs.existsSync(o));
});

test('"remove from list" can be undone by importing the same folder', () => {
  const { c, a, dir } = setup(); c.removeAccount(a.id, false); const { account } = c.addAccount({id:'Again', shared: true, existingDir: dir });
  A.equal(account.id, a.id); A.equal(account.dir, undefined);
});

test('clean-up period 0 is raised, damaged settings are flagged and left alone', () => {
  const { h, c, a, dir } = setup(); w(dir + '/settings.json', '{"cleanupPeriodDays":0}'); A.ok(c.syncRetention(a)); A.equal(c.retention(a), 30);
  w(h + '/.claude/settings.json', '{"cleanupPeriodDays":365}'); w(dir + '/settings.json', '{bad'); A.ok(c.retentionAtRisk(a)); A.ok(!c.syncRetention(a)); A.equal(r(dir + '/settings.json'), '{bad');
});

const signIn = (dir, email, more = {}) => w(dir + '/.claude.json', JSON.stringify({ oauthAccount: { emailAddress: email, ...more } }));

test('accounts are named by their email, and an old name still works as an alias', () => {
  const { h, c, a, dir } = setup(); c.updateStore(s => { s.accounts[0].name = 'Client X'; s.mainName = 'Main'; });
  signIn(h, 'main@x.com'); signIn(dir, 'work@x.com', { fullName: 'Wo Rk', organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_20x' });
  A.ok(c.syncNames()); A.ok(!c.syncNames());
  A.deepEqual(c.all().map(x => x.name), ['main@x.com', 'work@x.com']); A.equal(c.find(a.id).alias, 'Client X');
  A.deepEqual(c.identity(a), { signedIn: true, email: 'work@x.com', person: 'Wo Rk', plan: 'Max 20x' });
  fs.unlinkSync(dir + '/.claude.json'); A.ok(!c.identity(a).signedIn); c.syncNames(); A.equal(c.find(a.id).name, 'work@x.com');
  signIn(dir, 'other@x.com'); c.syncNames(); A.equal(c.find(a.id).name, 'other@x.com');
});

test('odd or half-written sign-in files never break the list', () => {
  const { c, a, dir } = setup();
  for (const t of ['', '{', 'null', '{"oauthAccount":null}', '{"oauthAccount":{"emailAddress":5}}']) { w(dir + '/.claude.json', t); A.ok(!c.identity(a).email); c.syncNames(); }
});

test('adding again reuses an account that was never signed in', () => {
  const { h, c, a, dir } = setup(); A.equal(c.unused(true).id, a.id); A.equal(c.unused(false), undefined);
  const p = otherWindow(h, a.id); try { A.equal(c.unused(true), undefined); } finally { p.kill(); }
  signIn(dir, 'w@x.com'); c.syncNames(); A.equal(c.unused(true), undefined);
});
