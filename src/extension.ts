import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  Account,
  conflictingSessions,
  Core,
  LinkReport,
  MAIN,
  NEW_NAME,
  OVERRIDE_VARS,
  pathKey,
  Store,
} from "./core";

const CLAUDE = "anthropic.claude-code";
const VAR = "CLAUDE_CONFIG_DIR";
const EMPTY_WINDOW = "(no folder)";

let core: Core;
let active: Account;
let ctx: vscode.ExtensionContext;
let bar: vscode.StatusBarItem;
let log: vscode.OutputChannel;
const warned = new Set<string>();
let startLinks: LinkReport = { linked: [], conflicts: [], errors: [] };
let lastMark = Date.now();

/**
 * Runs while this file loads, not in activate(): VS Code starts Claude Code at the same moment when it
 * restores a chat tab, and may call its activate() first. The variable must already be right by then.
 */
const early = chooseAccount();

function chooseAccount(): {
  claudeWasFirst: boolean;
  had?: string;
  want?: string;
  error?: any;
} {
  const claudeWasFirst = !!vscode.extensions.getExtension(CLAUDE)?.isActive;
  const had = process.env[VAR];
  let want: string | undefined;
  try {
    core = new Core(undefined, had);
    active = currentAccount();
    want = core.envFor(active);
  } catch (error: any) {
    // Leave Claude Code exactly as it would be without this extension. activate() reports it.
    return { claudeWasFirst, had, error };
  }
  if (want) {
    process.env[VAR] = want;
  } else {
    delete process.env[VAR];
  }
  // Links and the clean-up period must be right before Claude Code reads them.
  try {
    startLinks = core.ensureLinks(active);
    core.syncRetention(active);
    core.markWindow(active.id, windowKey());
  } catch (e: any) {
    startLinks.errors.push(e.message ?? String(e));
  }
  return { claudeWasFirst, had, want };
}

export function activate(context: vscode.ExtensionContext) {
  ctx = context;
  log = vscode.window.createOutputChannel("Claude Switch");
  context.subscriptions.push(log);
  if (early.error) {
    failedToStart(early.error);
    return;
  }
  const { claudeWasFirst, had, want } = early;
  log.appendLine(
    `${new Date().toISOString()} window=${windowKey()} account=${active.id} ${VAR}=${want ?? "(not set)"} claudeStartedFirst=${claudeWasFirst}`,
  );

  const terms = context.environmentVariableCollection;
  terms.description = "Uses this window's Claude account in terminals";
  // An empty value counts as "not set" for Claude Code. Needed when the window itself inherited another account's folder.
  if (want) {
    terms.replace(VAR, want);
  } else if (had) {
    terms.replace(VAR, "");
  } else {
    terms.clear();
  }

  bar = vscode.window.createStatusBarItem(
    "claudeswitch.account",
    vscode.StatusBarAlignment.Right,
    95,
  );
  bar.name = "Claude account";
  bar.command = "claudeswitch.menu";
  context.subscriptions.push(bar);

  const cmd = (id: string, fn: (...a: any[]) => any) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(
        `claudeswitch.${id}`,
        async (...a: any[]) => {
          try {
            return await fn(...a);
          } catch (e: any) {
            log.appendLine(`${id}: ${e.stack ?? e}`);
            void vscode.window.showErrorMessage(
              `Claude Switch: ${e.message ?? e}`,
            );
          }
        },
      ),
    );
  cmd("menu", menu);
  cmd("addAccount", () => addAccount(true));
  cmd("addSeparateAccount", () => addAccount(false));
  cmd("importAccount", importAccount);
  cmd("removeAccount", removeAccount);
  cmd("openFolderAs", openFolderAs);
  cmd("reopenLatestChat", reopenLatestChat);
  cmd("toggleLock", toggleLock);
  cmd("setDefault", setDefault);
  cmd("copySettings", copySettings);
  cmd("checkSetup", checkSetup);
  // For keybindings: { "command": "claudeswitch.switchTo", "args": "me@example.com" }
  cmd("switchTo", async (name?: string) => {
    const a =
      typeof name === "string"
        ? core
            .all()
            .find(
              (x) =>
                x.id === name ||
                [x.name, x.alias].some(
                  (n) => n?.toLowerCase() === name.toLowerCase(),
                ),
            )
        : await pickAccount("Switch this window to");
    if (typeof name === "string" && !a) {
      throw new Error(`No account matches "${name}".`);
    }
    if (a) {
      await switchTo(a);
    }
  });

  refresh();
  const quick = setInterval(() => void finishSignIn().catch((e) => log.appendLine(`sign-in: ${e.stack ?? e}`)), 2000);
  context.subscriptions.push({ dispose: () => clearInterval(quick) });
  const timer = setInterval(() => {
    try {
      tick();
    } catch (e: any) {
      log.appendLine(`tick: ${e.message}`);
    }
  }, 8000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  setTimeout(
    () =>
      void afterStart(claudeWasFirst && had !== want).catch((e) =>
        log.appendLine(`start: ${e.stack ?? e}`),
      ),
    1500,
  );

  // Read-only view for tests and other extensions.
  return {
    activeAccount: () => active.id,
    configDir: () => core.envFor(active),
  };
}

export function deactivate() {
  // The variable lives only in this window's process, so there is nothing else to undo.
  core?.unmarkWindow();
}

function failedToStart(e: any) {
  log.appendLine(`could not start: ${e.stack ?? e}`);
  const text = `Claude Switch could not start, so this window uses Claude Code's normal account. ${e.message ?? e}`;
  bar = vscode.window.createStatusBarItem(
    "claudeswitch.account",
    vscode.StatusBarAlignment.Right,
    95,
  );
  bar.name = "Claude account";
  bar.text = "$(error) Claude Switch";
  bar.tooltip = text;
  bar.command = "claudeswitch.menu";
  bar.show();
  ctx.subscriptions.push(bar);
  for (const c of ctx.extension.packageJSON.contributes.commands) {
    ctx.subscriptions.push(
      vscode.commands.registerCommand(c.command, () => {
        log.show(true);
        void vscode.window.showErrorMessage(text);
      }),
    );
  }
  void vscode.window.showErrorMessage(text);
}

// ---------- helpers ----------

function windowKey(): string {
  const f = vscode.workspace.workspaceFile;
  if (f && f.scheme === "file") {
    return pathKey(f.fsPath);
  }
  const first = vscode.workspace.workspaceFolders?.[0];
  return first ? pathKey(first.uri.fsPath) : EMPTY_WINDOW;
}

function folders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((f) => f.uri.scheme === "file")
    .map((f) => f.uri.fsPath);
}

function folderKeys(): string[] {
  return folders().map(pathKey);
}

function currentAccount(s = core.readStore()): Account {
  return core.accountFor(windowKey(), s, folderKeys());
}

function currentLock(s = core.readStore()) {
  return core.locksFor(windowKey(), s, folderKeys()).find((l) => l.account);
}

function clearLocks(s: Store) {
  for (const l of core.locksFor(windowKey(), s, folderKeys())) {
    delete s.locks[l.key];
  }
}

/** Locks the folders too, so opening them outside this workspace stays covered. */
function setLock(s: Store, id: string) {
  clearLocks(s);
  for (const k of [windowKey(), ...folderKeys()]) {
    s.locks[k] = id;
  }
  s.windows[windowKey()] = id;
}

function isBusy(): boolean {
  const open = folders();
  return open.length
    ? core.busyIn(active, open).length > 0
    : core
        .liveSessions([active])
        .some(
          (x) =>
            !["idle", "unknown"].includes(x.status) &&
            !!x.cwd &&
            pathKey(x.cwd) === pathKey(core.home),
        );
}

async function okToInterrupt(): Promise<boolean> {
  const go = "Continue Anyway";
  return (
    !isBusy() ||
    (await vscode.window.showWarningMessage(
      "Claude is still working in this project.",
      {
        modal: true,
        detail:
          "This stops the reply in progress or the question it is waiting on. The conversation so far is saved.",
      },
      go,
    )) === go
  );
}

/** What is shown next to the email. */
function details(a: Account, s?: Store): string {
  const i = core.identity(a);
  return [
    i.person,
    i.plan,
    i.signedIn ? "" : "not signed in",
    s && a.id === MAIN ? "main" : "",
    a.shared ? "" : "separate chats",
    s && a.id === s.defaultAccount && s.accounts.length ? "default" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function refresh() {
  try {
    core.syncNames();
  } catch (e: any) {
    log.appendLine(`names: ${e.message}`);
  }
  const s = core.readStore();
  active = core.find(active.id, s) ?? active;
  const id = core.identity(active),
    locked = !!currentLock(s);
  bar.text = `$(claude-switch-logo) ${id.signedIn ? active.name : active.name === NEW_NAME ? "Sign in" : `${active.name} (sign in)`}${locked ? " $(lock)" : ""}`;
  bar.backgroundColor = id.signedIn
    ? undefined
    : new vscode.ThemeColor("statusBarItem.warningBackground");
  bar.tooltip = `Claude account for this window: ${active.name}\n${details(active)}${locked ? "\nThis project is locked to this account" : ""}\nClick to switch`;
  bar.show();
}

function restart() {
  const how = vscode.workspace
    .getConfiguration("claudeswitch")
    .get<string>("switchMethod");
  return vscode.commands.executeCommand(
    how === "restartExtensions"
      ? "workbench.action.restartExtensionHost"
      : "workbench.action.reloadWindow",
  );
}

async function openClaude(params = "") {
  await vscode.env.openExternal(
    vscode.Uri.parse(`${vscode.env.uriScheme}://${CLAUDE}/open${params}`),
  );
}

/** Shows Claude's own panel. Without a sign-in it is Claude's sign-in screen. */
async function showClaude() {
  const terminal = vscode.workspace
    .getConfiguration("claudeCode")
    .get<boolean>("useTerminal");
  try {
    await vscode.commands.executeCommand(
      terminal ? "claude-vscode.terminal.open" : "claude-vscode.editor.openLast",
    );
  } catch (e: any) {
    log.appendLine(`open Claude: ${e.message ?? e}`);
    await openClaude();
  }
}

async function pickAccount(
  title: string,
  accounts = core.all(),
): Promise<Account | undefined> {
  const p = await vscode.window.showQuickPick(
    accounts.map((a) => ({ label: a.name, description: details(a), a })),
    { title },
  );
  return p?.a;
}

// ---------- switching ----------

/** `toSignIn`: a new account. Using it for this project's chats is asked after sign-in, when its email is known. */
async function switchTo(target: Account, toSignIn = false): Promise<void> {
  const key = windowKey(),
    s = core.readStore();
  if (target.id === active.id && currentAccount(s).id === active.id) {
    void vscode.window.showInformationMessage(
      `This window already uses ${active.name}.`,
    );
    return;
  }
  const held = currentLock(s),
    lock = held?.account;
  if (held && lock && lock.id !== target.id) {
    const go = "Unlock and Switch";
    if (
      (await vscode.window.showWarningMessage(
        `This project is locked to ${lock.name}.`,
        {
          modal: true,
          detail: `You locked ${held.key} so its chats are only used with that account. Unlock it and switch to ${target.name}?`,
        },
        go,
      )) !== go
    ) {
      return;
    }
  }

  if (!(await prepare(target)) || !(await okToInterrupt())) {
    return;
  }
  const choice = lock || toSignIn
    ? "yes"
    : await askMixing(
        active,
        target,
        key,
        folders().some((f) => core.latestChat(active, f)),
      );
  if (choice === "lock") {
    core.updateStore((x) => setLock(x, active.id));
    refresh();
    return;
  }
  if (choice === "no") {
    return;
  }
  core.updateStore((x) => {
    // Another window may have removed it while the questions were open.
    if (!core.find(target.id, x)) {
      throw new Error(`${target.name} was removed.`);
    }
    if (lock?.id !== target.id) {
      clearLocks(x);
    }
    x.windows[key] = target.id;
  });
  await ctx.globalState.update("justSwitched", { key, at: Date.now() });
  await ctx.globalState.update(
    "signingIn",
    toSignIn
      ? ({ key, id: target.id, from: active.id, at: Date.now() } as SigningIn)
      : undefined,
  );
  await restart();
}

/** Gets an account ready. If anything fails, everything stays exactly as it was. */
async function prepare(target: Account): Promise<boolean> {
  const links = core.ensureLinks(target);
  if (links.errors.length) {
    throw new Error(
      `${target.name} is not ready: ${links.errors.join("; ")}`,
    );
  }
  if (core.retentionAtRisk(target)) {
    throw new Error(
      `The settings.json of ${target.name} is damaged (${core.settingsOf(target).error}). Claude Code could then delete old shared chats early. Fix the file or use "Copy Settings" first.`,
    );
  }
  if (links.conflicts.length && !(await offerMerge(target))) {
    return false;
  }
  core.syncRetention(target);
  return true;
}

/** Asked once per project and account, before a project's chats can go through a different account. */
async function askMixing(
  from: Account,
  to: Account,
  key: string,
  hasChats: boolean,
): Promise<"yes" | "no" | "lock"> {
  const pair = `${key}|${to.id}`;
  if (
    from.id === to.id ||
    !from.shared ||
    !to.shared ||
    !hasChats ||
    core.readStore().approved.includes(pair)
  ) {
    return "yes";
  }
  const go = "Switch",
    keep = `Lock to ${from.name}`;
  const c = await vscode.window.showWarningMessage(
    `Use ${to.name} in this project?`,
    {
      modal: true,
      detail: `When you continue a chat, the whole conversation is sent through ${to.name}. For client or company work, check that this is allowed. You are asked once per project and account.`,
    },
    go,
    ...(key === windowKey() && key !== EMPTY_WINDOW ? [keep] : []),
  );
  if (c === go) {
    core.updateStore((x) => {
      if (!x.approved.includes(pair)) {
        x.approved.push(pair);
      }
    });
    return "yes";
  }
  return c === keep ? "lock" : "no";
}

async function offerMerge(a: Account): Promise<boolean> {
  const go = "Merge";
  if (
    (await vscode.window.showWarningMessage(
      `${a.name} has chats of its own that are not shared yet.`,
      {
        modal: true,
        detail:
          "Merge them into your shared history? The originals are kept in a backup folder inside that account.",
      },
      go,
    )) !== go
  ) {
    return false;
  }
  const m = core.mergeAndLink(a);
  if (m.errors.length) {
    throw new Error(m.errors.join("\n"));
  }
  tellMerge(m);
  return true;
}

function tellMerge(m: { backup?: string; copied: number; keptMain: string[] }) {
  if (!m.backup && !m.copied && !m.keptMain.length) {
    return;
  }
  for (const k of m.keptMain) {
    log.appendLine(`merge: kept the shared copy of ${k}`);
  }
  const extra = m.keptMain.length
    ? ` ${m.keptMain.length} files differed, so the shared copy was kept (names are in the Claude Switch log).`
    : "";
  void vscode.window.showInformationMessage(
    `Merged ${m.copied} files.${extra}${m.backup ? ` Originals: ${m.backup}` : " The originals were left where they are."}`,
  );
}

// ---------- commands ----------

async function menu() {
  const s = core.readStore(),
    locked = !!currentLock(s);
  type Item = vscode.QuickPickItem & { run?: () => any };
  const items: Item[] = [
    {
      label: "Switch this window to",
      kind: vscode.QuickPickItemKind.Separator,
    },
    ...core.all(s).map((a) => ({
      label: `$(${a.id === active.id ? "check" : "account"}) ${a.name}`,
      description: details(a, s),
      run: () => switchTo(a),
    })),
    { label: "Accounts", kind: vscode.QuickPickItemKind.Separator },
    {
      label: "$(add) Add account",
      description: "opens Claude's sign-in",
      run: () => addAccount(true),
    },
    {
      label: "$(add) Add account with separate chats",
      description: "never shares chats with your other accounts",
      run: () => addAccount(false),
    },
    ...(core.identity(active).signedIn
      ? []
      : [
          {
            label: "$(sign-in) Sign in",
            run: showClaude,
          },
        ]),
    {
      label: "$(empty-window) Open a folder with another account...",
      run: openFolderAs,
    },
    { label: "$(history) Reopen the latest chat", run: reopenLatestChat },
    {
      label: locked
        ? "$(unlock) Unlock this project"
        : `$(lock) Lock this project to ${active.name}`,
      run: toggleLock,
    },
    { label: "$(star-empty) Set the default account...", run: setDefault },
    ...(s.accounts.length
      ? [
          {
            label: "$(copy) Copy settings from the main account...",
            run: copySettings,
          },
          { label: "$(trash) Remove account...", run: removeAccount },
        ]
      : []),
    {
      label: "$(folder-opened) Use an existing Claude folder...",
      run: importAccount,
    },
    { label: "$(pulse) Check setup", run: checkSetup },
  ];
  const p = await vscode.window.showQuickPick(items, {
    title: "Claude accounts",
    placeHolder: `This window uses ${active.name}`,
  });
  await p?.run?.();
}

async function askShared(): Promise<boolean | undefined> {
  const p = await vscode.window.showQuickPick(
    [
      {
        label: "Share chats with my other accounts",
        description: "recommended",
        detail: "You can continue the same conversation after switching.",
        v: true,
      },
      {
        label: "Keep chats separate",
        detail:
          "This account never sees your other chats, and they never see its chats.",
        v: false,
      },
    ],
    { title: "Chat history", ignoreFocusOut: true },
  );
  return p?.v;
}

interface SigningIn {
  key: string;
  id: string;
  /** The account this window used before. */
  from: string;
  at: number;
}

async function addAccount(shared: boolean) {
  const bad = shared && core.selfTest();
  if (bad) {
    throw new Error(
      `This drive does not support folder links, so chats cannot be shared. ${bad}`,
    );
  }
  const a = core.unused(shared) ?? core.addAccount({ shared }).account;
  if (a.id === active.id) {
    await showClaude();
    return;
  }
  await switchTo(a, true);
}

let finishing = false;

/** Runs after Claude's sign-in completes for an account added in this window. */
async function finishSignIn() {
  const p = ctx.globalState.get<SigningIn>("signingIn");
  if (finishing || !p || p.key !== windowKey() || p.id !== active.id) {
    return;
  }
  const email = core.identity(active).email;
  if (!email) {
    return;
  }
  finishing = true;
  try {
    await ctx.globalState.update("signingIn", undefined);
    refresh();
    const s = core.readStore();
    const twin = core
      .all(s)
      .find((x) => x.id !== active.id && core.identity(x).email === email);
    if (twin) {
      const go = "Use the One I Had";
      if (
        (await vscode.window.showWarningMessage(
          `${email} was already added.`,
          {
            modal: true,
            detail:
              "Claude Switch can go back to it and remove this extra copy. To add a different account, sign out in your browser or choose another account on Claude's sign-in page.",
          },
          go,
        )) === go
      ) {
        await ctx.globalState.update("removeCopy", active.id);
        await goBackTo(twin);
      }
      return;
    }
    const from = core.find(p.from, s) ?? core.mainAccount(s);
    const choice = await askMixing(
      from,
      active,
      p.key,
      folders().some((f) => core.latestChat(active, f)),
    );
    if (choice === "yes") {
      const b = "Reopen Latest Chat";
      void vscode.window
        .showInformationMessage(`Signed in as ${email}.`, b)
        .then((c) => c && reopenLatestChat());
    } else {
      await goBackTo(from, choice === "lock");
    }
  } finally {
    finishing = false;
  }
}

async function goBackTo(a: Account, lock = false) {
  core.updateStore((x) => {
    if (lock) {
      setLock(x, a.id);
    }
    x.windows[windowKey()] = a.id;
  });
  await ctx.globalState.update("justSwitched", {
    key: windowKey(),
    at: Date.now(),
  });
  await restart();
}

async function importAccount() {
  const pick = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    title: "Pick a folder you already use as CLAUDE_CONFIG_DIR",
    openLabel: "Use This Folder",
  });
  if (!pick?.[0]) {
    return;
  }
  const dir = pick[0].fsPath;
  if (
    ![".claude.json", ".credentials.json", "projects", "settings.json"].some(
      (f) => fs.existsSync(path.join(dir, f)),
    )
  ) {
    throw new Error(
      "That does not look like a Claude folder. It should contain .claude.json or a projects folder.",
    );
  }
  const shared = await askShared();
  if (shared === undefined) {
    return;
  }
  const { account, merge } = core.addAccount({
    shared,
    existingDir: dir,
  });
  tellMerge(merge);
  refresh();
  await offerUse(account);
}

async function offerUse(a: Account) {
  const here = "Use in This Window",
    other = "Open Another Folder";
  const c = await vscode.window.showInformationMessage(
    `${a.name} is ready. Where do you want to use it?`,
    here,
    other,
  );
  if (c === here) {
    await switchTo(a);
  } else if (c === other) {
    await openFolderAs(a);
  }
}

async function openFolderAs(given?: Account) {
  const a =
    given && typeof given.id === "string"
      ? given
      : await pickAccount("Open a folder with");
  if (!a) {
    return;
  }
  const pick = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    title: `Open with ${a.name}`,
    openLabel: "Open Folder",
  });
  if (!pick?.[0]) {
    return;
  }
  const key = pathKey(pick[0].fsPath);
  if (key === windowKey()) {
    await switchTo(a);
    return;
  }
  const s = core.readStore(),
    lock = core.locksFor(key, s).find((l) => l.account)?.account;
  if (lock && lock.id !== a.id) {
    throw new Error(
      `That project is locked to ${lock.name}. Open it and unlock it first.`,
    );
  }
  const from = core.accountFor(key, s);
  if (
    !(await prepare(a)) ||
    (await askMixing(from, a, key, !!core.latestChat(from, pick[0].fsPath))) !==
      "yes"
  ) {
    return;
  }
  core.updateStore((x) => {
    if (!core.find(a.id, x)) {
      throw new Error(`${a.name} was removed.`);
    }
    x.windows[key] = a.id;
  });
  await vscode.commands.executeCommand("vscode.openFolder", pick[0], {
    forceNewWindow: true,
  });
}

async function reopenLatestChat() {
  const best = folders()
    .map((f) => core.latestChat(active, f))
    .filter((x): x is { id: string; when: number } => !!x)
    .sort((a, b) => b.when - a.when)[0];
  if (!best) {
    void vscode.window.showInformationMessage(
      "No saved chat was found for this folder.",
    );
    return;
  }
  await openClaude(`?session=${encodeURIComponent(best.id)}`);
}

async function toggleLock() {
  if (windowKey() === EMPTY_WINDOW) {
    throw new Error("Open a folder first.");
  }
  const lock = currentLock();
  if (lock && lock.key !== windowKey() && !folderKeys().includes(lock.key)) {
    const go = "Unlock It";
    if (
      (await vscode.window.showWarningMessage(
        `This project is covered by the lock on ${lock.key}.`,
        { modal: true, detail: "Unlocking affects everything in that folder." },
        go,
      )) !== go
    ) {
      return;
    }
  }
  core.updateStore((s) => {
    if (lock) {
      clearLocks(s);
      // Without this, a window that only had the lock would fall back to the default account.
      s.windows[windowKey()] = active.id;
    } else {
      setLock(s, active.id);
    }
  });
  refresh();
  void vscode.window.showInformationMessage(
    lock
      ? "This project can use any account again."
      : `This project now only uses ${active.name}.`,
  );
}

async function setDefault() {
  const a = await pickAccount("Default account for folders you have not set");
  const go = "Set Default";
  if (
    a &&
    a.id !== core.readStore().defaultAccount &&
    (await vscode.window.showWarningMessage(
      `Use ${a.name} by default?`,
      {
        modal: true,
        detail:
          "Every project without its own choice uses it from the next time it opens, including projects that already have chats. Projects you switched or locked keep their account.",
      },
      go,
    )) === go
  ) {
    core.updateStore((s) => {
      s.defaultAccount = a.id;
    });
    refresh();
  }
}

async function copySettings() {
  const a = await pickAccount(
    "Copy settings, CLAUDE.md and shortcuts to",
    core.readStore().accounts,
  );
  if (!a) {
    return;
  }
  const go = "Copy";
  if (
    (await vscode.window.showWarningMessage(
      `Replace the settings of ${a.name}?`,
      {
        modal: true,
        detail:
          'The current files are kept next to them with ".before-copy" at the end. API keys and forced logins are not copied.',
      },
      go,
    )) !== go
  ) {
    return;
  }
  const done = core.copySettings(a, true);
  core.syncRetention(a);
  void vscode.window.showInformationMessage(
    done.length
      ? `Copied ${done.join(", ")}.`
      : "The main account has no settings to copy.",
  );
}

async function removeAccount() {
  const a = await pickAccount("Remove", core.readStore().accounts);
  if (!a) {
    return;
  }
  if (a.id === active.id) {
    throw new Error(
      `This window is using ${a.name}. Switch to another account first.`,
    );
  }
  const keep = "Remove from List",
    del = "Delete Sign-in and Settings";
  const s = core.readStore(),
    locks = Object.keys(s.locks).filter((k) => s.locks[k] === a.id),
    own = core.ownHistory(a);
  const detail = (a.dir
    ? `The folder ${a.dir} is left as it is.`
    : a.shared
      ? "Your shared chats are not deleted either way."
      : 'This account keeps its chats separately. "Delete" removes those chats for good.')
    + (!a.dir && a.shared && own.length
      ? `\n\nBut its folder also holds chats that are not in the shared history (${own.join(", ")}). "Delete" removes those for good.`
      : "")
    + (locks.length
      ? `\n\nThese projects are locked to it and will lose their lock: ${locks.join(", ")}`
      : "");
  const c = await vscode.window.showWarningMessage(
    `Remove ${a.name}?`,
    { modal: true, detail },
    ...(a.dir ? [keep] : [keep, del]),
  );
  if (c !== keep && c !== del) {
    return;
  }
  const left = core.removeAccount(a.id, c === del);
  refresh();
  if (left) {
    void vscode.window.showWarningMessage(
      `Removed ${a.name}, but some files could not be deleted. They may include its sign-in. Delete this folder after a restart: ${left}`,
    );
    return;
  }
  void vscode.window.showInformationMessage(`Removed ${a.name}.`);
}

// ---------- background checks ----------

async function afterStart(claudeTooEarly: boolean) {
  const sw = ctx.globalState.get<{ key: string; at: number }>("justSwitched");
  const switched =
    !!sw && sw.key === windowKey() && Date.now() - sw.at < 90_000;
  if (switched) {
    await ctx.globalState.update("justSwitched", undefined);
  }

  if (!vscode.extensions.getExtension(CLAUDE)) {
    const b = "Show It";
    void vscode.window
      .showWarningMessage(
        "Claude Switch needs the official Claude Code extension.",
        b,
      )
      .then(
        (c) =>
          c &&
          vscode.commands.executeCommand(
            "workbench.extensions.search",
            `@id:${CLAUDE}`,
          ),
      );
  } else if (claudeTooEarly) {
    const b = "Reload";
    void vscode.window
      .showWarningMessage(
        `Claude Code started before Claude Switch, so this window may not be using ${active.name} yet.`,
        b,
      )
      .then(
        (c) =>
          c && vscode.commands.executeCommand("workbench.action.reloadWindow"),
      );
  }

  warnAtStart();
  const links = startLinks;
  for (const e of links.errors) {
    log.appendLine(`links: ${e}`);
  }
  if (links.errors.length) {
    void vscode.window.showErrorMessage(
      `Claude Switch could not share chats for ${active.name}. Run "Claude Switch: Check Setup".`,
    );
  }
  if (links.conflicts.length) {
    const b = "Check Setup";
    void vscode.window
      .showWarningMessage(
        `Some chats of ${active.name} are not shared yet.`,
        b,
      )
      .then((c) => c && checkSetup());
  }
  if (configSetsVar().length) {
    const b = "Remove It";
    void vscode.window
      .showWarningMessage(
        `Your VS Code setting claudeCode.environmentVariables also sets ${VAR}. It overrides Claude Switch, so switching has no effect.`,
        b,
      )
      .then((c) => c && removeConfigVar());
  }

  const signedIn = core.identity(active).signedIn;
  const copy = ctx.globalState.get<string>("removeCopy");
  if (copy && copy !== active.id) {
    await ctx.globalState.update("removeCopy", undefined);
    // The window that used it has only just closed, so give its processes a moment.
    setTimeout(() => {
      try {
        const a = core.find(copy);
        if (a && !a.dir && !core.ownHistory(a).length) {
          core.removeAccount(a.id, true);
        }
      } catch (e: any) {
        void vscode.window.showWarningMessage(
          `The extra copy could not be removed yet: ${e.message} Use "Remove Account" later.`,
        );
      }
      refresh();
    }, 5000);
  }
  if (switched && !signedIn) {
    await showClaude();
    void vscode.window.showInformationMessage(
      "Sign in with Claude in the panel that just opened. The account's email appears here when you are done.",
    );
  } else if (switched) {
    const b = "Reopen Latest Chat";
    void vscode.window
      .showInformationMessage(
        `This window now uses ${active.name}.`,
        b,
      )
      .then((c) => c && reopenLatestChat());
  } else if (
    !core.readStore().accounts.length &&
    !ctx.globalState.get("welcomed")
  ) {
    await ctx.globalState.update("welcomed", true);
    const b = "Add Account";
    void vscode.window
      .showInformationMessage(
        'Claude Switch is ready. Add your second account to start switching.',
        b,
      )
      .then(
        (c) => c && vscode.commands.executeCommand("claudeswitch.addAccount"),
      );
  }
}

/** Problems that would make the shown account wrong or put chats at risk. */
function warnAtStart() {
  const check = (text: string) => {
    log.appendLine(`warning: ${text}`);
    const b = "Check Setup";
    void vscode.window
      .showWarningMessage(text, b)
      .then((c) => c && vscode.commands.executeCommand("claudeswitch.checkSetup"));
  };
  if (core.storeTrouble) {
    check(
      core.storeTrouble === "backup"
        ? "The Claude Switch account list was damaged, so the previous copy is in use. Check that this window shows the right account."
        : "The Claude Switch account list was damaged and had to be rebuilt. Names, locks and project choices were lost, so check the account before you continue a chat.",
    );
  }
  if (core.ignoredBase) {
    check(
      `${VAR} is set to ${core.ignoredBase}, but your accounts share chats in ${core.base}. Claude Switch keeps using ${core.base}.`,
    );
  }
  const locks = core.locksFor(windowKey(), undefined, folderKeys());
  if (locks.some((l) => !l.account)) {
    check(
      `This project was locked to an account that no longer exists. It now uses ${active.name}.`,
    );
  }
  const names = new Set(locks.flatMap((l) => l.account?.name ?? []));
  if (names.size > 1) {
    check(
      `Folders in this window are locked to different accounts (${[...names].join(", ")}). It uses ${active.name} for all of them.`,
    );
  }
  if (separateProcesses()) {
    check(
      "Claude Code and Claude Switch run in separate processes, so switching has no effect in this window.",
    );
  }
  if (core.retentionAtRisk(active)) {
    check(
      `The settings.json of ${active.name} is damaged. Claude Code could delete old shared chats early.`,
    );
  }
  if (active.id !== MAIN) {
    const forced = [
      ...core.overrides(active),
      ...folders().flatMap((f) => core.projectOverrides(f)),
      ...OVERRIDE_VARS.filter((v) => process.env[v]),
    ];
    if (forced.length) {
      check(
        `Claude Code may ignore ${active.name} in this window because of: ${forced.join(", ")}.`,
      );
    }
  }
}

function separateProcesses(): boolean {
  const aff =
    vscode.workspace
      .getConfiguration("extensions")
      .get<Record<string, unknown>>("experimental.affinity") ?? {};
  return Object.keys(aff).some((k) =>
    [CLAUDE, ctx.extension.id.toLowerCase()].includes(k.toLowerCase()),
  );
}

function tick() {
  // The first account may have been added after this window opened, so this also covers a missing file.
  if (Date.now() - lastMark > 30_000 || !core.isMarked()) {
    lastMark = Date.now();
    core.markWindow(active.id, windowKey());
  }
  refresh();
  const s = core.readStore(),
    now = currentAccount(s);
  if (now.id !== active.id && !warned.has(`moved:${now.id}`)) {
    warned.add(`moved:${now.id}`);
    const b = "Reload";
    void vscode.window
      .showInformationMessage(
        `This project is now set to ${now.name}, but this window still uses ${active.name}.`,
        b,
      )
      .then((c) => {
        warned.add(`moved:${now.id}`);
        if (c) {
          void okToInterrupt().then(
            (ok) =>
              ok &&
              vscode.commands.executeCommand("workbench.action.reloadWindow"),
          );
        }
      });
  }
  for (const g of conflictingSessions(core.liveSessions(core.all(s)))) {
    const k = `dup:${g
      .map((x) => x.pid)
      .sort()
      .join(",")}`;
    if (warned.has(k)) {
      continue;
    }
    warned.add(k);
    const names = [
      ...new Set(g.map((x) => core.find(x.accountId, s)?.name ?? x.accountId)),
    ].join(" and ");
    void vscode.window.showWarningMessage(
      `The same chat is being used in two places (${names}). Close one of them, or messages can go missing.`,
    );
  }
}

// ---------- check setup ----------

const TARGETS: [
  keyof NonNullable<ReturnType<vscode.WorkspaceConfiguration["inspect"]>>,
  vscode.ConfigurationTarget,
][] = [
  ["globalValue", vscode.ConfigurationTarget.Global],
  ["workspaceValue", vscode.ConfigurationTarget.Workspace],
  ["workspaceFolderValue", vscode.ConfigurationTarget.WorkspaceFolder],
];

function configSetsVar() {
  const uri = vscode.workspace.workspaceFolders?.[0]?.uri;
  const i = vscode.workspace
    .getConfiguration("claudeCode", uri)
    .inspect<{ name: string; value: string }[]>("environmentVariables");
  return TARGETS.filter(([k]) => {
    const v = (i as any)?.[k];
    return Array.isArray(v) && v.some((x) => x?.name === VAR);
  });
}

async function removeConfigVar() {
  const uri = vscode.workspace.workspaceFolders?.[0]?.uri;
  const c = vscode.workspace.getConfiguration("claudeCode", uri);
  for (const [k, t] of configSetsVar()) {
    const left = (
      (c.inspect("environmentVariables") as any)[k] as any[]
    ).filter((x) => x?.name !== VAR);
    await c.update("environmentVariables", left.length ? left : undefined, t);
  }
  await vscode.commands.executeCommand("workbench.action.reloadWindow");
}

async function checkSetup() {
  const out: string[] = [];
  let problems = 0;
  const ok = (t: string) => out.push(`  OK       ${t}`);
  const info = (t: string) => out.push(`  NOTE     ${t}`);
  const bad = (t: string) => {
    problems++;
    out.push(`  PROBLEM  ${t}`);
  };
  const s = core.readStore();

  out.push("This computer");
  const claude = vscode.extensions.getExtension(CLAUDE);
  if (claude) {
    ok(`Claude Code extension ${claude.packageJSON.version}`);
  } else {
    bad("The official Claude Code extension is not installed.");
  }
  const link = core.selfTest();
  if (link) {
    bad(`Folder links do not work here: ${link}`);
  } else {
    ok("Folder links work: write, read and safe removal");
  }
  if (process.env[VAR] === core.envFor(active)) {
    ok(
      `This window uses ${active.name}: ${core.envFor(active) ?? core.base}`,
    );
  } else {
    bad(
      `Something changed ${VAR} after Claude Switch set it. Reload the window.`,
    );
  }
  if (configSetsVar().length) {
    bad(
      `claudeCode.environmentVariables sets ${VAR}, which overrides Claude Switch. Remove that entry.`,
    );
  }
  const forced = OVERRIDE_VARS.filter((v) => process.env[v]);
  if (forced.length) {
    bad(
      `${forced.join(", ")} is set in Windows or your shell. Claude Code may use it instead of your signed-in accounts.`,
    );
  }
  if (separateProcesses()) {
    bad(
      "extensions.experimental.affinity puts Claude Code and Claude Switch in separate processes. Remove that entry.",
    );
  }
  for (const f of folders()) {
    const o = core.projectOverrides(f);
    if (o.length) {
      bad(
        `${path.join(f, ".claude")} sets ${o.join(", ")}, so Claude Code may ignore the account.`,
      );
    }
  }
  if (core.storeTrouble) {
    bad(
      `The account list was damaged. ${core.storeTrouble === "backup" ? "The previous copy is in use." : "It was rebuilt from the folders, without locks and project choices."} A damaged file is kept next to it.`,
    );
  }
  if (core.ignoredBase) {
    info(
      `${VAR} is set to ${core.ignoredBase}, but the accounts share ${core.base}, so that is used.`,
    );
  }
  if (core.customBase) {
    info(
      `Your main Claude folder is ${core.base}, because ${VAR} was already set.`,
    );
  }

  const emails = new Map<string, string>();
  const mergeable: Account[] = [];
  for (const a of core.all(s)) {
    out.push("", `Account ${a.name}  ${core.dirOf(a)}`);
    const id = core.identity(a);
    if (id.signedIn) {
      ok(`Signed in${id.email ? ` as ${[id.email, id.person, id.plan].filter(Boolean).join(", ")}` : ""}`);
    } else {
      info("Not signed in yet");
    }
    if (id.email) {
      const twin = emails.get(id.email);
      if (twin) {
        bad(`This email was added twice. Remove one of them.`);
      } else {
        emails.set(id.email, a.id);
      }
    }
    const st = core.settingsOf(a);
    if (st.error) {
      bad(`settings.json cannot be read: ${st.error}`);
    }
    const o = core.overrides(a);
    if (o.length) {
      bad(
        `settings.json contains ${o.join(", ")}, so Claude Code may ignore this sign-in.`,
      );
    }
    if (a.id === MAIN) {
      continue;
    }
    if (!a.shared) {
      info("Keeps its chats separate");
      continue;
    }
    const l = core.ensureLinks(a);
    if (l.errors.length) {
      bad(`Links failed: ${l.errors.join("; ")}`);
    }
    if (l.conflicts.length) {
      bad(`Has unshared data in: ${l.conflicts.join(", ")}`);
      mergeable.push(a);
    }
    if (!l.errors.length && !l.conflicts.length) {
      ok(
        l.linked.length
          ? `Shared history repaired (${l.linked.join(", ")})`
          : "Shared history is linked",
      );
    }
    const mainDays = core.retention(core.mainAccount());
    if (core.retention(a) > mainDays) {
      info(
        `Keeps chats for ${core.retention(a)} days, but the main account deletes shared chats after ${mainDays}.`,
      );
    }
    if (core.syncRetention(a)) {
      ok(
        `Chat clean-up period raised to ${core.retention(a)} days to match the main account`,
      );
    }
  }
  const dup = conflictingSessions(core.liveSessions(core.all(s)));
  if (dup.length) {
    out.push("");
    bad("The same chat is being used in two places right now. Close one.");
  }

  log.appendLine("");
  log.appendLine(`Check setup, ${new Date().toLocaleString()}`);
  for (const l of out) {
    log.appendLine(l);
  }
  log.appendLine("");
  log.appendLine(
    problems ? `${problems} problem(s) found.` : "Everything looks good.",
  );
  log.show(true);
  for (const a of mergeable) {
    await offerMerge(a);
  }
  refresh();
  return { problems, lines: out };
}
