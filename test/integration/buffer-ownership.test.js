const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Range, TextBuffer } = require("lumine");
const removeTemporaryDirectory = require("../helpers/temporary-directory");

describe("find-references preview buffer ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let View, editor, directory, temporaryRoot, betaPath, gammaPath, panels, loads, hold;
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  beforeEach(async (t) => {
    await lumine.packages.activatePackage("find-references");
    View = require("../../lib/references-view");
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporaryRoot, "references-cache-")),
    );
    const alphaPath = path.join(directory, "alpha.js");
    betaPath = path.join(directory, "beta.js");
    gammaPath = path.join(directory, "gamma.js");
    for (const [file, text] of [
      [alphaPath, "alpha source\n"],
      [betaPath, "beta preview\n"],
      [gammaPath, "gamma preview\n"],
    ])
      fs.writeFileSync(file, text);
    lumine.project.setPaths([directory]);
    editor = await lumine.workspace.open(alphaPath);
    panels = [];
    loads = [];
    hold = new Map();
    const load = TextBuffer.load.bind(TextBuffer);
    t.mock.method(TextBuffer, "load", async (...args) => {
      const buffer = await load(...args);
      loads.push(buffer);
      const gate = hold.get(args[0]);
      if (gate) {
        hold.delete(args[0]);
        await gate.promise;
      }
      return buffer;
    });
  });

  afterEach(async () => {
    for (const panel of panels) await panel.destroy();
    await lumine.packages.deactivatePackage("find-references");
    await lumine.workspace.discardEditorWindows();
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
    for (const buffer of loads) if (!buffer.isDestroyed()) buffer.destroy();
    lumine.project.setPaths([]);
    await removeTemporaryDirectory(directory);
  });

  const references = (...files) =>
    files.map((file) => ({ path: file, range: new Range([0, 0], [0, 4]) }));
  function createPanel(files, manager = { findReferencesAtPosition: async () => null }) {
    const uri = View.nextUri();
    View.setReferences(uri, {
      editor,
      manager,
      marker: editor.markBufferRange([
        [0, 0],
        [0, 4],
      ]),
      references: references(...files),
      symbolName: "alpha",
    });
    const panel = new View(uri);
    panels.push(panel);
    return panel;
  }

  it("loads only the mounted groups of a large result and releases offscreen previews", async () => {
    const files = Array.from({ length: 500 }, (_, i) => path.join(directory, "group-" + i + ".js"));
    const gate = deferred();
    TextBuffer.load.mock.mockImplementation(async (filePath) => {
      await gate.promise;
      const buffer = new TextBuffer({ text: "preview " + filePath });
      loads.push(buffer);
      return buffer;
    });
    const panel = createPanel(files);
    panel.refs.results.style.cssText = "height:180px;overflow:auto;flex:none";
    globalThis.attachToDOM(panel.element);
    await conditionPromise(() => panel.cacheOwner.pending.size === 4);
    assert.equal(TextBuffer.load.mock.callCount(), 4);
    gate.resolve();
    await conditionPromise(() => panel.bufferCache.has(files[0]));
    const original = panel.bufferCache.get(files[0]);
    panel.moveTo(panel.lastNavigationIndex);
    await conditionPromise(() => panel.bufferCache.has(files.at(-1)));
    assert.equal(original.isDestroyed(), true);
    assert.ok(panel.bufferCache.size < 80);
    assert.equal(panel.activeElement.dataset.filePath, files.at(-1));
  });

  function openDraft(pane, filePath, text) {
    const buffer = new TextBuffer({ filePath, text });
    const draft = lumine.workspace.buildTextEditor({ buffer });
    draft.setGrammar(editor.getGrammar());
    pane.addItem(draft);
    return draft;
  }

  it("refreshes once per shared buffer and releases its listeners with the last split", async (t) => {
    const first = await lumine.workspace.open(betaPath);
    const buffer = first.getBuffer().retain();
    try {
      t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
      const stops = t.mock.method(buffer, "onDidStopChanging");
      const modes = t.mock.method(buffer, "onDidChangeLanguageMode");
      const find = t.mock.fn(async () => null);
      const panel = createPanel([betaPath], { findReferencesAtPosition: find });
      const stop = stops.mock.calls.at(-1);
      const grammar = modes.mock.calls.at(-1);
      const second = first.copy();
      lumine.workspace.paneForItem(first).splitRight({ items: [second] });
      assert.equal(second.getBuffer(), buffer);
      assert.equal(panel.bufferCache.has(editor.getPath()), false);

      buffer.append("first edit");
      buffer.emitDidStopChangingEvent();
      assert.equal(find.mock.callCount(), 1);
      assert.equal(find.mock.calls.at(0).arguments[0], editor);

      first.destroy();
      assert.equal(stop.result.disposed, false);
      assert.equal(grammar.result.disposed, false);
      buffer.append("second edit");
      buffer.emitDidStopChangingEvent();
      assert.equal(find.mock.callCount(), 2);

      second.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(stop.result.disposed, true);
      assert.equal(grammar.result.disposed, true);
      buffer.emitDidStopChangingEvent();
      stop.arguments[0]();
      assert.equal(find.mock.callCount(), 2);
    } finally {
      buffer.release();
    }
  });

  it("keeps the original source editor when its active split changes grammar", async (t) => {
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    const split = editor.copy();
    lumine.workspace.paneForItem(editor).splitRight({ items: [split] });
    assert.equal(lumine.workspace.getActiveTextEditor(), split);
    const find = t.mock.fn(async () => null);
    const panel = createPanel([editor.getPath()], { findReferencesAtPosition: find });

    split.setGrammar(lumine.grammars.nullGrammar);
    assert.deepEqual(panel.references, []);
    assert.equal(find.mock.callCount(), 0);
    split.setGrammar(grammar);
    assert.equal(find.mock.callCount(), 1);
    assert.equal(find.mock.calls.at(0).arguments[0], editor);
    await panel.destroy();
    split.setGrammar(lumine.grammars.nullGrammar);
    split.setGrammar(grammar);
    assert.equal(find.mock.callCount(), 1);
  });

  it("updates a preview's grammar after the split that first presented it closes", async (t) => {
    const first = await lumine.workspace.open(betaPath);
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    first.setGrammar(grammar);
    const panel = createPanel([betaPath]);
    const split = first.copy();
    lumine.workspace.paneForItem(first).splitRight({ items: [split] });
    first.destroy();
    const refresh = t.mock.method(panel, "refresh", () => {});
    split.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(panel.bufferCache.get(betaPath), null);
    split.setGrammar(grammar);
    assert.equal(panel.bufferCache.get(betaPath), split.getBuffer());
    assert.equal(refresh.mock.callCount(), 0);
  });

  it("keeps the replacement editor's results when the previous refresh replies late", async (t) => {
    const result = deferred();
    const find = t.mock.fn(
      ((value) => () => {
        return value;
      })(result.promise),
    );
    const manager = { findReferencesAtPosition: find };
    const panel = createPanel([betaPath], manager);
    const originalMarker = panel.marker;
    const refresh = panel.refresh();
    let replacement;
    try {
      const [source, position, { sourceRequest }] = find.mock.calls.at(-1).arguments;
      assert.equal(find.mock.callCount(), 1);
      assert.equal(source, editor);
      assert.deepEqual(position, originalMarker.getBufferRange().start);
      assert.equal(sourceRequest.signal.aborted, false);
      replacement = await lumine.workspace.open(gammaPath);
      const marker = replacement.markBufferRange([
        [0, 0],
        [0, 4],
      ]);
      const current = references(gammaPath);
      View.setReferences(panel.uri, {
        editor: replacement,
        marker,
        references: current,
        symbolName: "replacement",
      });
      assert.equal(sourceRequest.signal.aborted, true);

      result.resolve({ references: references(betaPath), symbolName: "stale" });
      await refresh;

      assert.equal(originalMarker.isDestroyed(), true);
      assert.equal(panel.editor, replacement);
      assert.equal(panel.marker, marker);
      assert.equal(panel.references, current);
      assert.equal(panel.symbolName, "replacement");
    } finally {
      result.resolve(null);
      await Promise.allSettled([refresh]);
    }
  });

  it("keeps the current rows until the latest overlapping refresh returns", async (t) => {
    const older = deferred();
    const newer = deferred();
    const find = t.mock.fn(
      (
        (values) => () =>
          values.shift()
      )([older.promise, newer.promise]),
    );
    const panel = createPanel([betaPath], { findReferencesAtPosition: find });
    const initial = panel.references;
    const first = panel.refresh();
    const second = panel.refresh();
    try {
      older.resolve({ references: references(gammaPath), symbolName: "early result" });
      await first;
      assert.equal(panel.references, initial);
      assert.equal(panel.symbolName, "alpha");

      const current = references(gammaPath);
      newer.resolve({ references: current, symbolName: "latest result" });
      await second;
      assert.equal(panel.references, current);
      assert.equal(panel.symbolName, "latest result");
    } finally {
      older.resolve(null);
      newer.resolve(null);
      await Promise.allSettled([first, second]);
    }
  });

  it("destroys a real owned load that completes after the preview closes", async () => {
    const gate = deferred();
    hold.set(betaPath, gate);
    const panel = createPanel([betaPath]);
    const cache = panel.bufferCache;
    await conditionPromise(() => loads.length === 1);
    const buffer = loads[0];
    await panel.destroy();
    gate.resolve();
    await flushMicrotasks();

    assert.equal(buffer.isDestroyed(), true);
    assert.equal(cache.has(betaPath), false);
  });

  it("retires a replaced cache and destroys its late load without changing the latest previews", async () => {
    const gate = deferred();
    hold.set(betaPath, gate);
    const panel = createPanel([betaPath]);
    const cache = panel.bufferCache;
    await conditionPromise(() => loads.length === 1);
    const old = loads[0];
    await panel.update({ references: references(gammaPath), symbolName: "new symbol" });
    await conditionPromise(() => panel.bufferCache.has(gammaPath));
    gate.resolve();
    await flushMicrotasks();

    assert.equal(old.isDestroyed(), true);
    assert.equal(cache.has(betaPath), false);
    assert.equal(panel.bufferCache.has(betaPath), false);
    assert.equal(panel.bufferCache.get(gammaPath).lineForRow(0), "gamma preview");
    assert.equal(panel.symbolName, "new symbol");
  });

  it("releases completed owned previews when the cache changes or the view closes", async () => {
    const panel = createPanel([betaPath]);
    await conditionPromise(() => panel.bufferCache.has(betaPath));
    const old = panel.bufferCache.get(betaPath);
    await panel.update({ references: references(gammaPath) });
    await conditionPromise(() => panel.bufferCache.has(gammaPath));
    const current = panel.bufferCache.get(gammaPath);

    assert.equal(old.isDestroyed(), true);
    await panel.destroy();
    assert.equal(current.isDestroyed(), true);
  });

  it("borrows live workspace buffers and preserves their unsaved text after close", async () => {
    const borrowed = editor.getBuffer();
    editor.setText("unsaved alpha\n");
    const panel = createPanel([editor.getPath()]);

    assert.equal(panel.bufferCache.get(editor.getPath()), borrowed);
    await panel.destroy();
    assert.equal(borrowed.isDestroyed(), false);
    assert.equal(editor.getText(), "unsaved alpha\n");
    assert.ok(loads.length === 0);
  });

  it("looks up each result path by index before and after the coalesced preview load", async (t) => {
    const panel = createPanel([editor.getPath()]);
    const scan = t.mock.method(lumine.workspace, "getTextEditors");
    const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    await panel.update({ references: references(betaPath, gammaPath, gammaPath) });
    await conditionPromise(
      () => panel.bufferCache.has(betaPath) && panel.bufferCache.has(gammaPath),
    );

    assert.equal(scan.mock.callCount(), 0);
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments).filter(([file]) => file === betaPath),
      [
        [betaPath, { exact: true }],
        [betaPath, { exact: true }],
      ],
    );
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments).filter(([file]) => file === gammaPath),
      [
        [gammaPath, { exact: true }],
        [gammaPath, { exact: true }],
      ],
    );
    assert.equal(TextBuffer.load.mock.callCount(), 2);
  });

  it("picks the destination window's draft after the panel moves", async () => {
    const workspace = lumine.workspace;
    const sourcePane = workspace.paneForItem(editor);
    const mainDraft = openDraft(sourcePane, betaPath, "main draft");
    const secondWindow = await workspace.openEditorWindow({ show: false });
    const destination = secondWindow.getEditorContainer().getActivePane();
    const remoteDraft = openDraft(destination, betaPath, "remote draft");
    const panel = createPanel([betaPath]);
    await workspace.open(panel, { pane: sourcePane });
    assert.equal(panel.bufferCache.get(betaPath), mainDraft.getBuffer());

    await workspace.movePaneItem(panel, { targetPane: destination });

    assert.equal(panel.bufferCache.get(betaPath), remoteDraft.getBuffer());
    assert.equal(TextBuffer.load.mock.callCount(), 0);
  });

  it("uses the panel window for a live draft opened while its disk load is pending", async () => {
    const workspace = lumine.workspace;
    const sourcePane = workspace.paneForItem(editor);
    const secondWindow = await workspace.openEditorWindow({ show: false });
    const destination = secondWindow.getEditorContainer().getActivePane();
    const gate = deferred();
    hold.set(betaPath, gate);
    const panel = createPanel([betaPath]);
    await workspace.open(panel, { pane: sourcePane });
    await conditionPromise(() => loads.length === 1);
    const owned = loads[0];
    try {
      await workspace.movePaneItem(panel, { targetPane: destination });
      openDraft(sourcePane, betaPath, "other window's draft");
      const local = openDraft(destination, betaPath, "the panel window's draft");
      gate.resolve();
      await conditionPromise(() => panel.bufferCache.has(betaPath));

      assert.equal(panel.bufferCache.get(betaPath), local.getBuffer());
      assert.equal(owned.isDestroyed(), true);
      assert.equal(TextBuffer.load.mock.callCount(), 1);
    } finally {
      gate.resolve();
    }
  });

  it("prefers a workspace buffer opened while its owned disk preview is still loading", async () => {
    const gate = deferred();
    hold.set(betaPath, gate);
    const panel = createPanel([betaPath]);
    await conditionPromise(() => loads.length === 1);
    const preview = loads[0];
    const current = await lumine.workspace.open(betaPath);
    current.setText("unsaved beta\n");
    gate.resolve();
    await flushMicrotasks();

    assert.equal(panel.bufferCache.get(betaPath), current.getBuffer());
    assert.equal(preview.isDestroyed(), true);
    await panel.destroy();
    assert.equal(current.isDestroyed(), false);
    assert.equal(current.getText(), "unsaved beta\n");
  });

  it("preserves an owned preview adopted by an actual workspace editor", async () => {
    const panel = createPanel([betaPath]);
    await conditionPromise(() => panel.bufferCache.has(betaPath));
    const buffer = panel.bufferCache.get(betaPath);
    const adopted = lumine.workspace.buildTextEditor({ buffer });
    await lumine.workspace.open(adopted);
    assert.equal(buffer.hasMultipleEditors(), false);
    await panel.destroy();

    assert.equal(buffer.isDestroyed(), false);
    assert.equal(adopted.getText(), "beta preview\n");
  });

  it("coalesces simultaneous completion requests for the same cache path", async () => {
    const gate = deferred();
    hold.set(betaPath, gate);
    const panel = createPanel([betaPath]);
    const completion = panel.completeBufferCache();
    await conditionPromise(() => loads.length >= 1);
    gate.resolve();
    await completion;
    await flushMicrotasks();

    assert.equal(TextBuffer.load.mock.callCount(), 1);
    assert.equal(panel.bufferCache.get(betaPath).isDestroyed(), false);
  });

  it("silently skips copying without creating another origin or preview buffer", async (t) => {
    const source = createPanel([betaPath, gammaPath]);
    await lumine.workspace.open(source);
    await conditionPromise(() => source.bufferCache.has(betaPath));
    const sourceBuffer = source.bufferCache.get(betaPath);
    const count = editor.getBuffer().getMarkerCount();
    const panes = lumine.workspace.getPanes();
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
    const errors = t.mock.method(lumine.notifications, "addError", () => {});
    assert.equal(await lumine.workspace.copyPaneItem(source, { splitDirection: "right" }), null);
    assert.equal(editor.getBuffer().getMarkerCount(), count);
    assert.equal(source.bufferCache.get(betaPath), sourceBuffer);
    assert.equal(sourceBuffer.isDestroyed(), false);
    assert.deepEqual(lumine.workspace.getPanes(), panes);
    assert.equal(warnings.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
  });

  it("retires separate query panels and their pending origins with their manager", async () => {
    const manager = lumine.packages.getActivePackage("find-references").mainModule.manager;
    const first = createPanel([betaPath], manager);
    const second = createPanel([gammaPath], manager);
    await lumine.workspace.open(first);
    await lumine.workspace.open(second);
    assert.notEqual(first.getSingletonKey(), second.getSingletonKey());
    const pendingURI = View.nextUri();
    const marker = editor.markBufferRange([
      [0, 0],
      [0, 4],
    ]);
    View.setReferences(pendingURI, { manager, marker });
    manager.dispose();
    assert.equal(first.isDestroyed(), true);
    assert.equal(second.isDestroyed(), true);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(View.instances.has(first.uri), false);
    assert.equal(View.instances.has(second.uri), false);
    assert.equal(View.pendingContexts.has(pendingURI), false);
  });

  it("moves a result panel with its original tracked marker and independent resource key", async () => {
    const source = createPanel([betaPath]);
    await lumine.workspace.open(source);
    const marker = source.marker;
    const root = source.element;
    const key = source.getSingletonKey();
    const moved = await lumine.workspace.movePaneItem(source, { splitDirection: "right" });
    assert.equal(moved.item, source);
    assert.equal(source.marker, marker);
    assert.equal(source.element, root);
    assert.equal(source.getSingletonKey(), key);
  });
});
