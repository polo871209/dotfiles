# mdview

A read-only markdown and HTML viewer inside Rex. It uses the system WebKit, not a browser. ⌃M picks a markdown or HTML file under the focused pane's folder, newest first, and shows it in a split to the right. ⌃⇧M shows it in a floating pane. ⌃M in the viewer, `q`, or Escape close it. `rex do mdview path=FILE` skips the picker. The viewer shows the file in the dark Kanagawa Wave style of the blog at `/Users/polo/app/blog`, and redraws it when the file changes on disk, for example after you save it or an agent edits it.

The pane is a normal Rex pane, so you can move it, float it, zoom it, or close it with Rex. Rex has no custom block types, so the `mdview` action in `rex/init.lua` opens a terminal pane that only keeps a socket to this extension open, and the extension draws the viewer over that pane. It works in the Rex app on this Mac, with the extensions loaded by `just rex`.

Every code block, in markdown and in HTML, has a copy button in its top-right corner that shows on hover. A link to another markdown or HTML file opens in the viewer, ⌘[ and ⌘] go back and forward, and a link to any other file opens in its default app.

An HTML file renders as its own page, with its relative files and its scripts. `html.css` replaces the page's colors and fonts with the blog's, and inverts inline SVG diagrams so that they turn dark. The page cannot reach pi, and it loads files from disk only under its own directory.

To send a review comment to pi, select text in the viewer and press Space Space. Type the comment and press Enter. pi gets a line-numbered snapshot of the selected source lines, then the comment, which starts a turn or steers the running one. If two or more pi run in the Rex session, the comment box lists them by Rex tab number and terminal title, and you press the tab number. Later comments in the same viewer go to that pi without asking, until it stops. A partly selected block counts whole. Comments work in HTML files too, where the selection maps to the source lines of the selected elements. This needs a pi that loads `rex-bridge.ts`.

## Build and test

Run these from the dotfiles root. Both commands download the pinned browser assets first.

```sh
just rex        # build the extensions, install the viewer's assets next to the dylib, patch and reopen Rex
just rex test   # Swift tests, including the parser options and the asset routes
```

## Where each part lives

The Rex side is the `mdview` action in `rex/init.lua`. It lists the files, opens the pane, and binds ⌃M and ⌃⇧M. The pane runs `nc` on the socket `~/Library/Caches/rex-mdview.sock` and sends one `Hello` line. When the viewer closes the socket, `nc` exits and Rex closes the pane. When you close the pane, `nc` ends and the viewer goes away. The viewer side is this directory.

- `Protocol.swift` holds the `Hello` line that the pane sends. Change it together with the action.
- `Mdview.swift` serves the socket and gives each pane its own `Viewer`. `Connection.swift` reads the lines of one socket.
- `PaneOverlay.swift` finds the Rex view of the pane and covers it, and passes the keyboard focus to the web view.
- `Viewer.swift` owns one `WebPage` for markdown and one for HTML files, the keys, and the comment flow. `PageHandlers.swift` holds the handlers for the page's messages and links. `FileWatcher.swift` reports changes to the file on disk.
- `PiBridge.swift` finds the pi listeners in the Rex session and sends them comments, in the protocol of `.pi/agent/extensions/rex-bridge.ts`.
- `Markdown.swift` calls cmark-gfm. `HTMLSource.swift` adds the source line of each start tag to an HTML file, for comments. `Assets.swift` serves `mdview://app/` from `Resources/`, installed as `mdview/` next to the dylib, and `mdview://file/` from disk: images for markdown, and any file under its own directory for an HTML file.
- `Resources/app.js` post-processes the markdown HTML the way GitHub does (alerts, task lists, heading ids), highlights code with Shiki, draws diagrams, builds the table of contents, keeps the scroll position across reloads, and keeps the Back and Forward history.
- `Resources/copy.js` adds the copy buttons, and `comment.js` adds the review comment box. Both run on both pages. On the HTML page they run in their own content world, so the file's scripts cannot write to the clipboard or send to pi.
- `Resources/theme.css` holds the palette, the Fira Code font, the copy button, and the comment box. `style.css` styles the markdown page, and `html.css` restyles HTML files.

## Change a dependency

The browser asset versions are variables at the top of `rex/extensions/justfile`. The `Resources/vendor/` directory is git-ignored and re-downloaded on every build. Shiki is bundled with esbuild into `vendor/shiki/`, one file per grammar and theme, and the page loads a grammar only when a code block uses it. swift-cmark is pinned to an exact version in `Package.swift`.

## Debug the page

Open Safari > Develop > your Mac > Rex while the viewer is open. The page is inspectable, so the console shows app.js errors. Swift errors and the pane lookup go to the unified log: `log show --last 10m --info --predicate 'subsystem == "local.rex-extensions"'`.
