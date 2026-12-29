# find-references

Highlight and list references to the symbol under the cursor.

References come from provider packages — typically language-server backends — and are shown as highlight decorations in every visible editor and as a dockable results panel.

Editor commands use the editor that dispatched them, including an inactive split. A pending lookup is discarded when its source text, path, or grammar changes. Panel lookups keep the position captured when requested while the cursor moves.

## Features

- **Auto highlight**: highlights references after a configurable delay, keeping the previous highlights visible until the next lookup finishes.
- **Results panel**: lists references grouped by file with line previews; a click jumps straight to the reference.
- **Live results**: the panel tracks its position through edits and refreshes whenever a referenced buffer changes.
- **Panel reuse**: a new lookup reuses the previous panel unless its results are pinned.
- **Noise guard**: skips highlighting when a provider reports an outsized share of the buffer lines, e.g. for a mundane token.
- **Scrollbar markers**: shows the reference occurrences on the scrollbar and minimap via the marker hub.

![Find a function definition and its call sites using TypeScript.](.github/demo.png)

## Installation

To install `find-references` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/find-references`.

## Commands

Commands available in `lumine-text-editor:not([mini])`:

- `find-references:highlight`: highlight references to the symbol under the cursor,
- `find-references:show-panel`: list references to the symbol under the cursor in a results panel.

## Usage

Very long source lines use bounded previews around each reference, with ellipses marking omitted display text. Copy still requests the complete source line; a line beyond the native clipboard string limit is rejected before reading, without truncation.

## Customization

The highlight can be adjusted in the `styles.css` file, e.g. change the occurrence color:

```css
lumine-text-editor .highlight.find-references-reference .region {
  background-color: color-mix(in srgb, var(--accent-indicator-color) 25%, transparent);
}
```

## Services

- `tree-view.sorting`: consumed to order reference groups by project and file while preserving the references within each file.
- [`find-references.provider`](docs/find-references.provider.md): consumed to request the references to a symbol from providers such as IDE backend packages.
- [`find-references.markers`](docs/find-references.markers.md): provided to report the reference occurrence markers currently highlighted in each editor.
- `marker.layer`: provided to draw the reference occurrences on the editor's overview maps (scrollbar, minimap).

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
