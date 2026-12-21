const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Range, TextBuffer } = require("lumine");
const removeTemporaryDirectory = require("./helpers/temporary-directory");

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

  beforeEach(async () => {
    jasmine.useRealClock();
    await lumine.packages.activatePackage("find-references");
    View = require("../lib/references-view");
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
    spyOn(TextBuffer, "load").and.callFake(async (...args) => {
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
    TextBuffer.load.and.callFake(async (filePath) => {
      await gate.promise;
      const buffer = new TextBuffer({ text: "preview " + filePath });
      loads.push(buffer);
      return buffer;
    });
    const panel = createPanel(files);
    panel.refs.results.style.cssText = "height:180px;overflow:auto;flex:none";
    jasmine.attachToDOM(panel.element);
    await conditionPromise(() => panel.cacheOwner.pending.size === 4);
    expect(TextBuffer.load.calls.count()).toBe(4);
    gate.resolve();
    await conditionPromise(() => panel.bufferCache.has(files[0]));
    const original = panel.bufferCache.get(files[0]);
    panel.moveTo(panel.lastNavigationIndex);
    await conditionPromise(() => panel.bufferCache.has(files.at(-1)));
    expect(original.isDestroyed()).toBeTrue();
    expect(panel.bufferCache.size).toBeLessThan(80);
    expect(panel.activeElement.dataset.filePath).toBe(files.at(-1));
  });

  function openDraft(pane, filePath, text) {
    const buffer = new TextBuffer({ filePath, text });
    const draft = lumine.workspace.buildTextEditor({ buffer });
    draft.setGrammar(editor.getGrammar());
    pane.addItem(draft);
    return draft;
  }

  it("refreshes once per shared buffer and releases its listeners with the last split", async () => {
    const first = await lumine.workspace.open(betaPath);
    const buffer = first.getBuffer().retain();
    try {
      spyOn(buffer, "debouncedEmitDidStopChangingEvent");
      const stops = spyOn(buffer, "onDidStopChanging").and.callThrough();
      const modes = spyOn(buffer, "onDidChangeLanguageMode").and.callThrough();
      const find = jasmine.createSpy("find references").and.resolveTo(null);
      const panel = createPanel([betaPath], { findReferencesAtPosition: find });
      const stop = stops.calls.mostRecent();
      const grammar = modes.calls.mostRecent();
      const second = first.copy();
      lumine.workspace.paneForItem(first).splitRight({ items: [second] });
      expect(second.getBuffer()).toBe(buffer);
      expect(panel.bufferCache.has(editor.getPath())).toBeFalse();

      buffer.append("first edit");
      buffer.emitDidStopChangingEvent();
      expect(find).toHaveBeenCalledTimes(1);
      expect(find.calls.first().args[0]).toBe(editor);

      first.destroy();
      expect(stop.returnValue.disposed).toBeFalse();
      expect(grammar.returnValue.disposed).toBeFalse();
      buffer.append("second edit");
      buffer.emitDidStopChangingEvent();
      expect(find).toHaveBeenCalledTimes(2);

      second.destroy();
      expect(buffer.isDestroyed()).toBeFalse();
      expect(stop.returnValue.disposed).toBeTrue();
      expect(grammar.returnValue.disposed).toBeTrue();
      buffer.emitDidStopChangingEvent();
      stop.args[0]();
      expect(find).toHaveBeenCalledTimes(2);
    } finally {
      buffer.release();
    }
  });

  it("keeps the original source editor when its active split changes grammar", async () => {
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    const split = editor.copy();
    lumine.workspace.paneForItem(editor).splitRight({ items: [split] });
    expect(lumine.workspace.getActiveTextEditor()).toBe(split);
    const find = jasmine.createSpy("find references").and.resolveTo(null);
    const panel = createPanel([editor.getPath()], { findReferencesAtPosition: find });

    split.setGrammar(lumine.grammars.nullGrammar);
    expect(panel.references).toEqual([]);
    expect(find).not.toHaveBeenCalled();
    split.setGrammar(grammar);
    expect(find).toHaveBeenCalledTimes(1);
    expect(find.calls.first().args[0]).toBe(editor);
    await panel.destroy();
    split.setGrammar(lumine.grammars.nullGrammar);
    split.setGrammar(grammar);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("updates a preview's grammar after the split that first presented it closes", async () => {
    const first = await lumine.workspace.open(betaPath);
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    first.setGrammar(grammar);
    const panel = createPanel([betaPath]);
    const split = first.copy();
    lumine.workspace.paneForItem(first).splitRight({ items: [split] });
    first.destroy();
    const refresh = spyOn(panel, "refresh");
    split.setGrammar(lumine.grammars.nullGrammar);
    expect(panel.bufferCache.get(betaPath)).toBeNull();
    split.setGrammar(grammar);
    expect(panel.bufferCache.get(betaPath)).toBe(split.getBuffer());
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps the replacement editor's results when the previous refresh replies late", async () => {
    const result = deferred();
    const find = jasmine.createSpy("find references").and.returnValue(result.promise);
    const manager = { findReferencesAtPosition: find };
    const panel = createPanel([betaPath], manager);
    const originalMarker = panel.marker;
    const refresh = panel.refresh();
    let replacement;
    try {
      const [source, position, { sourceRequest }] = find.calls.mostRecent().args;
      expect(find).toHaveBeenCalledTimes(1);
      expect(source).toBe(editor);
      expect(position).toEqual(originalMarker.getBufferRange().start);
      expect(sourceRequest.signal.aborted).toBeFalse();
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
      expect(sourceRequest.signal.aborted).toBeTrue();

      result.resolve({ references: references(betaPath), symbolName: "stale" });
      await refresh;

      expect(originalMarker.isDestroyed()).toBe(true);
      expect(panel.editor).toBe(replacement);
      expect(panel.marker).toBe(marker);
      expect(panel.references).toBe(current);
      expect(panel.symbolName).toBe("replacement");
    } finally {
      result.resolve(null);
      await Promise.allSettled([refresh]);
    }
  });

  it("keeps the current rows until the latest overlapping refresh returns", async () => {
    const older = deferred();
    const newer = deferred();
    const find = jasmine
      .createSpy("find references")
      .and.returnValues(older.promise, newer.promise);
    const panel = createPanel([betaPath], { findReferencesAtPosition: find });
    const initial = panel.references;
    const first = panel.refresh();
    const second = panel.refresh();
    try {
      older.resolve({ references: references(gammaPath), symbolName: "early result" });
      await first;
      expect(panel.references).toBe(initial);
      expect(panel.symbolName).toBe("alpha");

      const current = references(gammaPath);
      newer.resolve({ references: current, symbolName: "latest result" });
      await second;
      expect(panel.references).toBe(current);
      expect(panel.symbolName).toBe("latest result");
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

    expect(buffer.isDestroyed()).toBe(true);
    expect(cache.has(betaPath)).toBe(false);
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

    expect(old.isDestroyed()).toBe(true);
    expect(cache.has(betaPath)).toBe(false);
    expect(panel.bufferCache.has(betaPath)).toBe(false);
    expect(panel.bufferCache.get(gammaPath).lineForRow(0)).toBe("gamma preview");
    expect(panel.symbolName).toBe("new symbol");
  });

  it("releases completed owned previews when the cache changes or the view closes", async () => {
    const panel = createPanel([betaPath]);
    await conditionPromise(() => panel.bufferCache.has(betaPath));
    const old = panel.bufferCache.get(betaPath);
    await panel.update({ references: references(gammaPath) });
    await conditionPromise(() => panel.bufferCache.has(gammaPath));
    const current = panel.bufferCache.get(gammaPath);

    expect(old.isDestroyed()).toBe(true);
    await panel.destroy();
    expect(current.isDestroyed()).toBe(true);
  });

  it("borrows live workspace buffers and preserves their unsaved text after close", async () => {
    const borrowed = editor.getBuffer();
    editor.setText("unsaved alpha\n");
    const panel = createPanel([editor.getPath()]);

    expect(panel.bufferCache.get(editor.getPath())).toBe(borrowed);
    await panel.destroy();
    expect(borrowed.isDestroyed()).toBe(false);
    expect(editor.getText()).toBe("unsaved alpha\n");
    expect(loads.length).toBe(0);
  });

  it("looks up each result path by index before and after the coalesced preview load", async () => {
    const panel = createPanel([editor.getPath()]);
    const scan = spyOn(lumine.workspace, "getTextEditors").and.callThrough();
    const lookup = spyOn(lumine.workspace, "getTextEditorsForPath").and.callThrough();
    await panel.update({ references: references(betaPath, gammaPath, gammaPath) });
    await conditionPromise(
      () => panel.bufferCache.has(betaPath) && panel.bufferCache.has(gammaPath),
    );

    expect(scan).not.toHaveBeenCalled();
    expect(lookup.calls.allArgs().filter(([file]) => file === betaPath)).toEqual([
      [betaPath, { exact: true }],
      [betaPath, { exact: true }],
    ]);
    expect(lookup.calls.allArgs().filter(([file]) => file === gammaPath)).toEqual([
      [gammaPath, { exact: true }],
      [gammaPath, { exact: true }],
    ]);
    expect(TextBuffer.load).toHaveBeenCalledTimes(2);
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
    expect(panel.bufferCache.get(betaPath)).toBe(mainDraft.getBuffer());

    await workspace.movePaneItem(panel, { targetPane: destination });

    expect(panel.bufferCache.get(betaPath)).toBe(remoteDraft.getBuffer());
    expect(TextBuffer.load).not.toHaveBeenCalled();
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

      expect(panel.bufferCache.get(betaPath)).toBe(local.getBuffer());
      expect(owned.isDestroyed()).toBeTrue();
      expect(TextBuffer.load).toHaveBeenCalledTimes(1);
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

    expect(panel.bufferCache.get(betaPath)).toBe(current.getBuffer());
    expect(preview.isDestroyed()).toBe(true);
    await panel.destroy();
    expect(current.isDestroyed()).toBe(false);
    expect(current.getText()).toBe("unsaved beta\n");
  });

  it("preserves an owned preview adopted by an actual workspace editor", async () => {
    const panel = createPanel([betaPath]);
    await conditionPromise(() => panel.bufferCache.has(betaPath));
    const buffer = panel.bufferCache.get(betaPath);
    const adopted = lumine.workspace.buildTextEditor({ buffer });
    await lumine.workspace.open(adopted);
    expect(buffer.hasMultipleEditors()).toBe(false);
    await panel.destroy();

    expect(buffer.isDestroyed()).toBe(false);
    expect(adopted.getText()).toBe("beta preview\n");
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

    expect(TextBuffer.load).toHaveBeenCalledTimes(1);
    expect(panel.bufferCache.get(betaPath).isDestroyed()).toBe(false);
  });

  it("silently skips copying without creating another origin or preview buffer", async () => {
    const source = createPanel([betaPath, gammaPath]);
    await lumine.workspace.open(source);
    await conditionPromise(() => source.bufferCache.has(betaPath));
    const sourceBuffer = source.bufferCache.get(betaPath);
    const count = editor.getBuffer().getMarkerCount();
    const panes = lumine.workspace.getPanes();
    const warnings = spyOn(lumine.notifications, "addWarning");
    const errors = spyOn(lumine.notifications, "addError");
    expect(await lumine.workspace.copyPaneItem(source, { splitDirection: "right" })).toBeNull();
    expect(editor.getBuffer().getMarkerCount()).toBe(count);
    expect(source.bufferCache.get(betaPath)).toBe(sourceBuffer);
    expect(sourceBuffer.isDestroyed()).toBe(false);
    expect(lumine.workspace.getPanes()).toEqual(panes);
    expect(warnings).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("retires separate query panels and their pending origins with their manager", async () => {
    const manager = lumine.packages.getActivePackage("find-references").mainModule.manager;
    const first = createPanel([betaPath], manager);
    const second = createPanel([gammaPath], manager);
    await lumine.workspace.open(first);
    await lumine.workspace.open(second);
    expect(first.getSingletonKey()).not.toBe(second.getSingletonKey());
    const pendingURI = View.nextUri();
    const marker = editor.markBufferRange([
      [0, 0],
      [0, 4],
    ]);
    View.setReferences(pendingURI, { manager, marker });
    manager.dispose();
    expect(first.isDestroyed()).toBe(true);
    expect(second.isDestroyed()).toBe(true);
    expect(marker.isDestroyed()).toBe(true);
    expect(View.instances.has(first.uri)).toBe(false);
    expect(View.instances.has(second.uri)).toBe(false);
    expect(View.pendingContexts.has(pendingURI)).toBe(false);
  });

  it("moves a result panel with its original tracked marker and independent resource key", async () => {
    const source = createPanel([betaPath]);
    await lumine.workspace.open(source);
    const marker = source.marker;
    const root = source.element;
    const key = source.getSingletonKey();
    const moved = await lumine.workspace.movePaneItem(source, { splitDirection: "right" });
    expect(moved.item).toBe(source);
    expect(source.marker).toBe(marker);
    expect(source.element).toBe(root);
    expect(source.getSingletonKey()).toBe(key);
  });
});
