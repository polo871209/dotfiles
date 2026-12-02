# dotfiles

My macOS setup. The [Brewfile](Brewfile) and the [mise configuration](mise/config.toml) list every installed tool.

## Main tools

- Agent: [pi](https://pi.dev/), with [my extensions](.pi/agent/extensions/AGENTS.md)
- Terminal: [Rex](https://www.superlogical.com/rex/docs/installation)
- Editor: [Neovim](https://neovim.io/)
- Prompt: [zprompt](zprompt/)
- Completion: [Carapace](https://carapace.sh/)
- Versions and project environment: [mise](https://mise.jdx.dev/)
- History: [Atuin](https://docs.atuin.sh/cli/)
- Browser: [Zen](https://zen-browser.app/)
- Dictation: [Hex](https://anoma.ly/hex/)
- Launcher, clipboard history, and window management: [Nanocast](https://github.com/polo871209/nanocast)

## Set up a new Mac

1. Install the tools and link the configuration:

   ```bash
   git clone https://github.com/polo871209/dotfiles.git ~/dotfiles && cd ~/dotfiles
   cat dot_zshenv >| ~/.zshenv
   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
   eval "$(/opt/homebrew/bin/brew shellenv)"
   brew bundle install
   mise x just@latest -- just link
   mise install
   ```

2. Start a login shell, then build the prompt and finish the installs:

   ```bash
   exec zsh -l
   just zprompt
   uv tool install git+https://github.com/browser-use/jev-ultrafast.git
   touch ~/.hushlogin
   ./zen-browser/install.sh
   ```

3. Open Hex and finish its onboarding. Then run `just link` again to link the Hex settings.

4. Set up Atuin:

   ```bash
   atuin setup
   ```

5. Install [Rex](https://www.superlogical.com/rex/docs/installation). In a Rex terminal, run:

   ```bash
   rex terminfo setup
   just rex-settings-load
   ```

   `just rex-settings-load` restarts Rex with the settings in [rex/settings.json](rex/settings.json), such as the font, theme, and compact layout. After you change a Rex setting, run `just rex-settings-save` and commit the file. It saves only the settings that the file already lists, and it names any other new Rex setting so that you can add it.

6. Set up GitHub over SSH. When `gh auth login` asks, upload the new key:

   ```bash
   ssh-keygen -t ed25519
   gh auth login --git-protocol ssh
   git remote set-url origin git@github.com:polo871209/dotfiles.git
   ```

7. Install the agent skills:

   ```bash
   just restore-skill
   ```

8. Add the TypeSafe API key to the login keychain:

   ```bash
   security add-generic-password -a "$USER" -s typesafe-api-key -U -w
   ```

## Secrets stay in the keychain

No secret is in this repository or in the shell environment. Each tool reads its secret when it needs it:

- mise runs `gh auth token` for the GitHub API.
- pi runs the `security` command in [models.json](.pi/agent/models.json) for the TypeSafe key.
