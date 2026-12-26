const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("Reference panel opening ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let manager, editor, lease, View;
  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("find-references"))
      await lumine.packages.unloadPackage("find-references");
    lumine.config.set("find-references.autoHighlight", false);
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("symbol\n");
    manager = (await lumine.packages.activatePackage("find-references")).mainModule.manager;
    lease = manager.addProvider({
      isEditorSupported: () => true,
      findReferences: async () => ({
        symbolName: "symbol",
        references: [
          {
            path: __filename,
            range: [
              [0, 0],
              [0, 6],
            ],
          },
        ],
      }),
    });
    View = await manager.loadView();
  });
  afterEach(async () => {
    lease.dispose();
    await lumine.packages.deactivatePackage("find-references");
    editor.destroy();
  });
  const request = (manager, editor) =>
    manager.requestReferencesForPanel({ target: editor.getElement() });

  it("restores initial scroll once when focus precedes the adopted document's frame", async (t) => {
    const uri = View.nextUri();
    View.setReferences(uri, {
      manager,
      editor,
      marker: editor.markBufferRange([
        [0, 0],
        [0, 1],
      ]),
      references: [],
      presentationState: { scrollTop: 32 },
    });
    const panel = new View(uri);
    const host = document.createElement("iframe");
    globalThis.attachToDOM(host);
    try {
      const callbacks = [];
      t.mock.method(host.contentWindow, "requestAnimationFrame", (callback) =>
        callbacks.push(callback),
      );
      const cancel = t.mock.method(host.contentWindow, "cancelAnimationFrame", () => {});
      host.contentDocument.body.appendChild(panel.element);
      panel.didAttachToWindow();
      panel.didAttachToWindow();
      assert.equal(callbacks.length, 1);

      const restore = t.mock.method(panel, "restoreInitialScroll");
      const scroll = t.mock.setter(panel.refs.results, "scrollTop", () => {});
      panel.focus();
      assert.ok(cancel.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [1])));
      callbacks[0](1);
      assert.equal(restore.mock.callCount(), 1);
      assert.deepEqual(
        scroll.mock.calls.map((call) => call.arguments),
        [[32]],
      );
    } finally {
      // Move focus out of the adopted frame before destroying its document.
      editor.getElement().focus({ preventScroll: true });
      await panel.destroy();
      host.remove();
    }
  });

  it("keeps lookups independent across windows and reuses results in the invoking window", async () => {
    const workspace = lumine.workspace;
    const detached = await workspace.openEditorWindow({ show: false });
    const detachedPane = detached.getEditorContainer().getActivePane();
    const otherEditor = workspace.buildTextEditor();
    otherEditor.setGrammar(editor.getGrammar());
    otherEditor.setText("detached symbol\n");
    detachedPane.activateItem(otherEditor);
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    let firstMainRequest = true;
    let panelSignal, highlightSignal;
    lease.dispose();
    lease = manager.addProvider({
      isEditorSupported: () => true,
      findReferences: (source, _position, { signal, intent }) => {
        if (source === otherEditor) {
          if (intent === "highlight") highlightSignal = signal;
          return { symbolName: "detached", references: [] };
        }
        if (!firstMainRequest) return { symbolName: "main updated", references: [] };
        firstMainRequest = false;
        panelSignal = signal;
        entered.resolve();
        return result.promise;
      },
    });
    let pending;
    try {
      pending = request(manager, editor);
      await entered.promise;
      const otherPanel = await request(manager, otherEditor);
      const otherMarker = otherPanel.marker;
      assert.equal(workspace.paneForItem(otherPanel), detachedPane);
      assert.equal(otherPanel.overridable, true);

      await manager.requestReferencesUnderCursor(true, { target: otherEditor.getElement() });
      assert.notEqual(highlightSignal, undefined);
      assert.notEqual(highlightSignal, panelSignal);
      assert.equal(panelSignal.aborted, false);
      result.resolve({ symbolName: "main", references: [] });
      const panel = await pending;
      assert.notEqual(panel, otherPanel);
      assert.equal(workspace.paneForItem(panel), workspace.paneForItem(editor));
      assert.equal(panel.symbolName, "main");
      assert.equal(panel.overridable, true);

      assert.equal(await request(manager, editor), panel);
      assert.equal(panel.symbolName, "main updated");
      assert.equal(workspace.paneForItem(otherPanel), detachedPane);
      assert.equal(otherPanel.editor, otherEditor);
      assert.equal(otherPanel.symbolName, "detached");
      assert.equal(otherPanel.marker, otherMarker);
      assert.equal(otherMarker.isDestroyed(), false);
    } finally {
      result.resolve(null);
      await pending;
      await workspace.discardEditorWindows();
    }
  });

  for (const returnToOrigin of [false, true]) {
    it(`discards delayed panel results after the source moves${returnToOrigin ? " away and back" : " to another window"}`, async (t) => {
      const workspace = lumine.workspace;
      const origin = workspace.paneForItem(editor);
      const detached = await workspace.openEditorWindow({ show: false });
      const destination = detached.getEditorContainer().getActivePane();
      const entered = Promise.withResolvers();
      const result = Promise.withResolvers();
      lease.dispose();
      lease = manager.addProvider({
        isEditorSupported: () => true,
        findReferences: () => {
          entered.resolve();
          return result.promise;
        },
      });
      const open = t.mock.method(workspace, "open");
      const pending = lumine.commands.dispatch(editor.getElement(), "find-references:show-panel");
      try {
        await entered.promise;
        await workspace.movePaneItem(editor, { targetPane: destination });
        assert.equal(workspace.paneForItem(editor), destination);
        if (returnToOrigin) {
          await workspace.movePaneItem(editor, { targetPane: origin });
          assert.equal(workspace.paneForItem(editor), origin);
        }
        result.resolve({ symbolName: "obsolete", references: [] });
        await pending;
        assert.equal(open.mock.callCount(), 0);
        assert.ok(View.instances.size === 0);
        assert.ok(View.pendingContexts.size === 0);
        assert.ok(manager.pendingPanelMarkers.size === 0);
      } finally {
        result.resolve(null);
        await pending;
        await workspace.discardEditorWindows();
      }
    });
  }

  it("checks only owned result views and resolves multiple unpinned views in tab order", async (t) => {
    const workspace = lumine.workspace;
    const first = await request(manager, editor);
    first.togglePinned();
    const second = await request(manager, editor);
    const pane = workspace.paneForItem(first);
    assert.equal(workspace.paneForItem(second), pane);
    const window = pane.getContainer().getWindow();
    const scan = t.mock.method(workspace, "getPaneItems");
    const tabs = t.mock.method(pane, "getItems");
    const panes = t.mock.method(workspace, "getPanes");
    assert.equal(manager.reusablePanel(View, window), second);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(tabs.mock.callCount(), 0);
    assert.equal(panes.mock.callCount(), 0);

    first.togglePinned();
    pane.moveItem(second, 0);
    assert.equal(await request(manager, editor), second);
    pane.moveItem(first, 0);
    assert.equal(await request(manager, editor), first);
  });

  it("keeps a panel adopted by a newer lookup during the previous marker's close", async () => {
    const workspace = lumine.workspace;
    const panel = await request(manager, editor);
    const previousMarker = panel.marker;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const listener = workspace.onWillDestroyPaneItem(({ item }) => {
      if (item !== panel) return;
      entered.resolve();
      return release.promise;
    });
    const closing = panel.close();
    try {
      await entered.promise;
      assert.equal(await request(manager, editor), panel);
      assert.equal(previousMarker.isDestroyed(), true);
    } finally {
      release.resolve();
      listener.dispose();
      await closing;
    }
    assert.equal(panel.isDestroyed(), false);
    assert.equal(panel.marker.isDestroyed(), false);
    assert.equal(workspace.getPaneItemForURI(panel.uri), panel);
  });

  it("retires the origin and orphan after the opener consumes a cancelled request", async (t) => {
    let panel;
    t.mock.method(lumine.workspace, "open", async (uri) => {
      panel = new View(uri);
      return null;
    });
    assert.equal(await request(manager, editor), null);
    assert.equal(panel.isDestroyed(), true);
    assert.equal(panel.marker.isDestroyed(), true);
    assert.equal(View.instances.has(panel.uri), false);
    assert.ok(View.pendingContexts.size === 0);
    assert.ok(manager.pendingPanelMarkers.size === 0);
  });

  it("reports a rejected new opening and releases its pending context and origin marker", async (t) => {
    let marker;
    t.mock.method(lumine.workspace, "open", async (uri) => {
      marker = View.pendingContexts.get(uri).marker;
      throw new Error("Failed asynchronous opening");
    });
    const errors = t.mock.method(manager, "showProviderError");
    assert.equal(await request(manager, editor), null);
    assert.equal(errors.mock.callCount(), 1);
    assert.ok(View.pendingContexts.size === 0);
    assert.equal(marker.isDestroyed(), true);
    assert.ok(manager.pendingPanelMarkers.size === 0);
  });

  it("retires a newly constructed view when opening fails after the opener consumed its context", async (t) => {
    let panel;
    t.mock.method(lumine.workspace, "open", async (uri) => {
      panel = new View(uri);
      throw new Error("Failed after construction");
    });
    assert.equal(await request(manager, editor), null);
    assert.equal(panel.isDestroyed(), true);
    assert.equal(panel.marker.isDestroyed(), true);
    assert.equal(View.instances.has(panel.uri), false);
    assert.ok(View.pendingContexts.size === 0);
  });

  it("retains an already adopted live panel and marker when bringing it forward rejects", async (t) => {
    const panel = await request(manager, editor);
    const previousMarker = panel.marker;
    let adoptedMarker;
    const opening = t.mock.method(lumine.workspace, "open", async (item) => {
      assert.equal(item, panel);
      adoptedMarker = item.marker;
      throw new Error("Failed to reveal existing panel");
    });
    const errors = t.mock.method(manager, "showProviderError");
    assert.equal(await request(manager, editor), null);
    assert.equal(opening.mock.callCount(), 1);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(panel.isDestroyed(), false);
    assert.equal(panel.marker, adoptedMarker);
    assert.equal(adoptedMarker.isDestroyed(), false);
    assert.equal(previousMarker.isDestroyed(), true);
    assert.equal(View.instances.get(panel.uri), panel);
    assert.ok(manager.pendingPanelMarkers.size === 0);
  });

  it("does not destroy a later reused context when an older opening rejects", async (t) => {
    const panel = await request(manager, editor);
    let rejectOld;
    let entered;
    const started = new Promise((resolve) => (entered = resolve));
    const opening = t.mock.method(lumine.workspace, "open", () => {
      entered();
      return new Promise((_resolve, reject) => (rejectOld = reject));
    });
    const errors = t.mock.method(manager, "showProviderError");
    const previous = request(manager, editor);
    await started;
    const previousMarker = panel.marker;
    opening.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })(panel),
    );
    assert.equal(await request(manager, editor), panel);
    const currentMarker = panel.marker;
    rejectOld(new Error("Obsolete opening failed"));
    assert.equal(await previous, null);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(panel.marker, currentMarker);
    assert.equal(currentMarker.isDestroyed(), false);
    assert.equal(previousMarker.isDestroyed(), true);
    assert.equal(panel.isDestroyed(), false);
  });

  it("preserves a replacement pending context while retiring only the failed request's marker", async (t) => {
    let uri, originalMarker, replacement;
    t.mock.method(lumine.workspace, "open", async (openingURI) => {
      uri = openingURI;
      originalMarker = View.pendingContexts.get(uri).marker;
      replacement = {
        manager,
        editor,
        marker: editor.markBufferRange([
          [0, 0],
          [0, 0],
        ]),
        references: [],
      };
      View.setReferences(uri, replacement);
      throw new Error("Failed after context replacement");
    });
    assert.equal(await request(manager, editor), null);
    assert.equal(View.pendingContexts.get(uri), replacement);
    assert.equal(replacement.marker.isDestroyed(), false);
    assert.equal(originalMarker.isDestroyed(), true);
  });
});
