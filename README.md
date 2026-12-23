# Claude Switch

One Claude account per VS Code window, one shared chat history. Switch accounts and continue the same conversation.

Unofficial. Not made or endorsed by Anthropic. Claude is a trademark of Anthropic. It works alongside the official Claude Code extension, which must be installed.

![The Claude Switch menu in VS Code, listing two example accounts and the actions for them](media/demo.png)

## Install

Tested on Windows. Mac and Linux should work, but nobody has tried them with real sign-ins yet. If something breaks, please [open an issue](https://github.com/faizan2515/claude-switch/issues).

1. In VS Code open Extensions, search for **Claude Switch: switch accounts, keep the chat** and install it. Or download the `.vsix` from [Releases](https://github.com/faizan2515/claude-switch/releases) and run **Extensions: Install from VSIX...**.
2. Reload the window.
3. Run **Claude Switch: Check Setup**. "Folder links work" must say OK. No admin rights are needed.

## Use

1. Your current sign-in is the **main** account. Its email is in the status bar, bottom right.
2. Click it and choose **Add account**. The window reloads and Claude's own sign-in opens.
3. Sign in. The new email appears in the status bar. There is nothing to name.
4. Open your second project in another window. It keeps its own account.
5. To switch, click the email and pick another. Then continue the same chat. If its tab does not return, choose **Reopen the latest chat**.

**Add account with separate chats** does the same, but never shares chats with your other accounts.

Type `/status` in the Claude panel to confirm the account.

## Good to know

- Continuing a chat sends the whole conversation through the new account. Use **Lock this project** for client work that must stay on one account. The lock guards switching in Claude Switch; it does not hide or encrypt the files.
- MCP servers, plugins and folder trust are per account, so set them up once in each.
- Settings are copied when an account is created, not synced. Use **Copy settings** to refresh them.
- Do not use one chat in two windows at the same time.
- Claude Switch has no network code. It never opens `.credentials.json`; it only checks that the file exists. It parses `.claude.json` to show your email, name and plan, and saves only the email.
- It never switches accounts by itself.

## Where things are

| What                                      | Windows                                        | Mac and Linux                     |
| ----------------------------------------- | ---------------------------------------------- | --------------------------------- |
| Main account and all shared chats         | `%USERPROFILE%\.claude`                        | `~/.claude`                       |
| Each extra account's sign-in and settings | `%USERPROFILE%\.claude-accounts\<name>`        | `~/.claude-accounts/<name>`       |
| Account list and which project uses which | `%USERPROFILE%\.claude-accounts\accounts.json` | `~/.claude-accounts/accounts.json` |

On a Mac, Claude Code keeps sign-ins in the Keychain instead of these folders.

To delete an account, use **Remove account**. Do not delete its folder with other tools, because some of them follow links into your shared chats.

## If you uninstall or disable it

- Every window goes back to your **Main** account the next time it reloads. Quit VS Code fully if a window still shows another account.
- Shared chats stay in the main `.claude` folder and keep working.
- **Locks stop working**, because nothing is left to enforce them. A locked project opens with Main.
- After an uninstall and a restart or two, VS Code runs a small script that removes the links to your shared chats. It deletes no sign-ins, settings or chats. Installing again puts the links back. Disabling does not run it.
- Sign-ins and the chats of accounts with separate history stay in the `.claude-accounts` folder. To delete a sign-in, use **Remove account** before you uninstall.

## When something goes wrong

- If Claude Switch cannot start, it changes nothing, Claude Code uses its normal account, and the status bar shows an error.
- A damaged account list is replaced by the previous copy, or rebuilt from the folders. You get a warning, and the damaged file is kept.
- An account cannot be removed while a chat or another window uses it.
- A lock also covers subfolders, and workspaces that contain the locked folder.
- Terminals that were open before a switch keep the old account. Open a new one.

## Build from source

```
npm install
npm test
npm run package
```

`src/core.ts` holds all file logic. `src/extension.ts` holds the VS Code part. `src/uninstall.ts` runs after an uninstall.

## Release a new version

```
npm version patch
git push --follow-tags
```

Update `CHANGELOG.md` first. The tag starts `.github/workflows/release.yml`, which tests, publishes to the VS Code Marketplace and creates a GitHub release.

## License

[MIT](LICENSE) © Faizan Raza
