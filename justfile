dotfiles := justfile_directory()
rex_domain := "com.superlogical.rex"
rex_settings := dotfiles / "rex/settings.json"

default:
    @just --list

# Install and link everything that needs no input. Safe to run again.
setup:
    cp dot_zshenv ~/.zshenv
    brew bundle install
    {{ just_executable() }} link
    mise install
    mise x -- {{ just_executable() }} zprompt
    mise x -- npm ci --prefix .pi/agent/npm
    mise x -- uv tool install git+https://github.com/browser-use/jev-ultrafast.git
    touch ~/.hushlogin
    echo "$USER ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1" > "$TMPDIR/pi-caffeinate"
    sudo visudo -cf "$TMPDIR/pi-caffeinate"
    sudo install -m 440 -o root -g wheel "$TMPDIR/pi-caffeinate" /etc/sudoers.d/pi-caffeinate

# Stow, link global skills, and link Hex settings.json
link:
    #!/usr/bin/env bash
    set -euo pipefail
    stow .
    rm -rf ~/.pi
    ln -sfn {{dotfiles}}/.pi ~/.pi
    # atuin reads ~/.atuin/config.toml first, and writes its example config there whenever no config exists.
    mkdir -p ~/.atuin
    ln -sfn {{dotfiles}}/atuin/config.toml ~/.atuin/config.toml
    hex_settings="$HOME/Library/Application Support/hex/settings.json"
    hex_source="{{dotfiles}}/hex/settings.json"
    # Hex skips onboarding (permissions, model download) when settings.json already exists.
    if [[ ! -f "$HOME/Library/Application Support/hex/onboarding-complete" ]]; then
        echo "Skipped Hex: open Hex, finish onboarding, then run just link again"
    elif [[ "$(readlink "$hex_settings")" != "$hex_source" ]]; then
        ln -sfn "$hex_source" "$hex_settings"
        /Applications/Hex.app/Contents/MacOS/hex restart
    fi

# Install third-party skills into .agents/skills at the versions in skills-lock.json
restore-skill:
    DISABLE_TELEMETRY=1 GITHUB_TOKEN="$(gh auth token)" npx -y skills@latest experimental_install -a pi -y --frozen-lockfile

# Update third-party skills in .agents/skills from skills-lock.json
update-skill:
    DISABLE_TELEMETRY=1 GITHUB_TOKEN="$(gh auth token)" npx -y skills@latest update -p -y

# Update the Rex app settings listed in rex/settings.json, plus the KEYS given, from the running Rex
rex-settings-save *KEYS:
    #!/usr/bin/env python3
    import json, plistlib, re, subprocess
    with open("{{ rex_settings }}") as file:
        saved = json.load(file)
    keys = set(saved["values"]) | set(saved["json_data"]) | set("{{ KEYS }}".split())
    prefs = plistlib.loads(subprocess.run(["defaults", "export", "{{ rex_domain }}", "-"], check=True, capture_output=True).stdout)
    values, json_data = {}, {}
    for key in sorted(keys & prefs.keys()):
        if isinstance(prefs[key], bytes):
            json_data[key] = json.loads(prefs[key])
        else:
            values[key] = prefs[key]
    with open("{{ rex_settings }}", "w") as file:
        json.dump({"values": values, "json_data": json_data}, file, indent=2, sort_keys=True, ensure_ascii=False)
        file.write("\n")
    machine_state = re.compile(
        r"NSWindow Frame |NSSplitView |SU|Onboarding\.|InsertPath\.|Shortcuts\..*Prompt$|RexSync\.|rex\.sync\."
        r"|rex\.local-server\.|rex\.server\.tailnet-hostname$|rex-extensions\.pending\.collapsed$|ClaudeUsageFolded$"
        r"|Workspace\.(lastFocusedSession|programActivitySeen|launchKeyboardLayoutID)$"
    )
    unsaved = sorted(key for key in prefs.keys() - keys if not machine_state.match(key))
    if unsaved:
        print("Not saved. Check each value, then run `just rex-settings-save KEY` to add it:", *unsaved, sep="\n  ")

# Apply rex/settings.json to the Rex app, and reopen Rex if it was open
rex-settings-load:
    #!/usr/bin/env python3
    import json, plistlib, subprocess, time
    def rex_running():
        return subprocess.run(["pgrep", "-xq", "Rex"]).returncode == 0
    was_running = rex_running()
    # Rex writes its settings back when it quits, so it must be closed before the import.
    if was_running:
        subprocess.run(["osascript", "-e", 'tell application id "{{ rex_domain }}" to quit'], check=True)
        for _ in range(50):
            if not rex_running():
                break
            time.sleep(0.2)
        else:
            raise SystemExit("Rex did not quit. Quit it (⌘Q) and run this again.")
    exported = subprocess.run(["defaults", "export", "{{ rex_domain }}", "-"], capture_output=True)
    prefs = plistlib.loads(exported.stdout) if exported.returncode == 0 else {}
    with open("{{ rex_settings }}") as file:
        saved = json.load(file)
    prefs.update(saved["values"])
    prefs.update({key: json.dumps(value).encode() for key, value in saved["json_data"].items()})
    subprocess.run(["defaults", "import", "{{ rex_domain }}", "-"], input=plistlib.dumps(prefs), check=True)
    # open passes this shell's environment to the app, so Rex would keep this pane's REX_BLOCK after the pane closes.
    if was_running:
        subprocess.run(["/usr/bin/open", "-b", "{{ rex_domain }}"], env={}, check=True)

# Rex app extensions, such as the ⌘K session picker and the ⌃M markdown viewer: `just rex` patches Rex, `just rex unpatch`
mod rex "rex/extensions"

# Build the zsh prompt and install it to ~/.local/bin, where zsh finds it
[working-directory: "zprompt"]
zprompt:
    cargo build --release --locked
    install -m 755 target/release/zprompt ~/.local/bin/zprompt

[working-directory: "zprompt"]
zprompt-test:
    cargo clippy --all-targets -- -D warnings
    cargo test
