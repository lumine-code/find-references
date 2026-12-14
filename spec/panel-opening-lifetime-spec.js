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
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  it("restores initial scroll once when focus precedes the adopted document's frame", async () => {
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
    jasmine.attachToDOM(host);
    try {
      const callbacks = [];
      spyOn(host.contentWindow, "requestAnimationFrame").and.callFake((callback) =>
        callbacks.push(callback),
      );
      const cancel = spyOn(host.contentWindow, "cancelAnimationFrame");
      host.contentDocument.body.appendChild(panel.element);
      panel.didAttachToWindow();
      panel.didAttachToWindow();
      expect(callbacks.length).toBe(1);

      const restore = spyOn(panel, "restoreInitialScroll").and.callThrough();
      const scroll = spyOnProperty(panel.refs.results, "scrollTop", "set");
      panel.focus();
      expect(cancel).toHaveBeenCalledWith(1);
      callbacks[0](1);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledOnceWith(32);
    } finally {
      // Move focus out of the adopted frame before destroying its document.
      editor.getElement().focus({ preventScroll: true });
      await panel.destroy();
      host.remove();
    }
  });

  it("keeps lookups independent across windows and reuses results in the invoking window", async () => {
    jasmine.useRealClock();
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
      expect(workspace.paneForItem(otherPanel)).toBe(detachedPane);
      expect(otherPanel.overridable).toBeTrue();

      await manager.requestReferencesUnderCursor(true, { target: otherEditor.getElement() });
      expect(highlightSignal).toBeDefined();
      expect(highlightSignal).not.toBe(panelSignal);
      expect(panelSignal.aborted).toBeFalse();
      result.resolve({ symbolName: "main", references: [] });
      const panel = await pending;
      expect(panel).not.toBe(otherPanel);
      expect(workspace.paneForItem(panel)).toBe(workspace.paneForItem(editor));
      expect(panel.symbolName).toBe("main");
      expect(panel.overridable).toBeTrue();

      expect(await request(manager, editor)).toBe(panel);
      expect(panel.symbolName).toBe("main updated");
      expect(workspace.paneForItem(otherPanel)).toBe(detachedPane);
      expect(otherPanel.editor).toBe(otherEditor);
      expect(otherPanel.symbolName).toBe("detached");
      expect(otherPanel.marker).toBe(otherMarker);
      expect(otherMarker.isDestroyed()).toBeFalse();
    } finally {
      result.resolve(null);
      await pending;
      await workspace.discardEditorWindows();
    }
  });

  for (const returnToOrigin of [false, true]) {
    it(`discards delayed panel results after the source moves${returnToOrigin ? " away and back" : " to another window"}`, async () => {
      jasmine.useRealClock();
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
      const open = spyOn(workspace, "open").and.callThrough();
      const pending = lumine.commands.dispatch(editor.getElement(), "find-references:show-panel");
      try {
        await entered.promise;
        await workspace.movePaneItem(editor, { targetPane: destination });
        expect(workspace.paneForItem(editor)).toBe(destination);
        if (returnToOrigin) {
          await workspace.movePaneItem(editor, { targetPane: origin });
          expect(workspace.paneForItem(editor)).toBe(origin);
        }
        result.resolve({ symbolName: "obsolete", references: [] });
        await pending;
        expect(open).not.toHaveBeenCalled();
        expect(View.instances.size).toBe(0);
        expect(View.pendingContexts.size).toBe(0);
        expect(manager.pendingPanelMarkers.size).toBe(0);
      } finally {
        result.resolve(null);
        await pending;
        await workspace.discardEditorWindows();
      }
    });
  }

  it("checks only owned result views and resolves multiple unpinned views in tab order", async () => {
    const workspace = lumine.workspace;
    const first = await request(manager, editor);
    first.togglePinned();
    const second = await request(manager, editor);
    const pane = workspace.paneForItem(first);
    expect(workspace.paneForItem(second)).toBe(pane);
    const window = pane.getContainer().getWindow();
    const scan = spyOn(workspace, "getPaneItems").and.callThrough();
    const tabs = spyOn(pane, "getItems").and.callThrough();
    const panes = spyOn(workspace, "getPanes").and.callThrough();
    expect(manager.reusablePanel(View, window)).toBe(second);
    expect(scan).not.toHaveBeenCalled();
    expect(tabs).not.toHaveBeenCalled();
    expect(panes).not.toHaveBeenCalled();

    first.togglePinned();
    pane.moveItem(second, 0);
    expect(await request(manager, editor)).toBe(second);
    pane.moveItem(first, 0);
    expect(await request(manager, editor)).toBe(first);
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
      expect(await request(manager, editor)).toBe(panel);
      expect(previousMarker.isDestroyed()).toBeTrue();
    } finally {
      release.resolve();
      listener.dispose();
      await closing;
    }
    expect(panel.isDestroyed()).toBeFalse();
    expect(panel.marker.isDestroyed()).toBeFalse();
    expect(workspace.getPaneItemForURI(panel.uri)).toBe(panel);
  });

  it("retires the origin and orphan after the opener consumes a cancelled request", async () => {
    let panel;
    spyOn(lumine.workspace, "open").and.callFake(async (uri) => {
      panel = new View(uri);
      return null;
    });
    expect(await request(manager, editor)).toBeNull();
    expect(panel.isDestroyed()).toBeTrue();
    expect(panel.marker.isDestroyed()).toBeTrue();
    expect(View.instances.has(panel.uri)).toBeFalse();
    expect(View.pendingContexts.size).toBe(0);
    expect(manager.pendingPanelMarkers.size).toBe(0);
  });

  it("reports a rejected new opening and releases its pending context and origin marker", async () => {
    let marker;
    spyOn(lumine.workspace, "open").and.callFake(async (uri) => {
      marker = View.pendingContexts.get(uri).marker;
      throw new Error("Failed asynchronous opening");
    });
    const errors = spyOn(manager, "showProviderError").and.callThrough();
    expect(await request(manager, editor)).toBeNull();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(View.pendingContexts.size).toBe(0);
    expect(marker.isDestroyed()).toBe(true);
    expect(manager.pendingPanelMarkers.size).toBe(0);
  });

  it("retires a newly constructed view when opening fails after the opener consumed its context", async () => {
    let panel;
    spyOn(lumine.workspace, "open").and.callFake(async (uri) => {
      panel = new View(uri);
      throw new Error("Failed after construction");
    });
    expect(await request(manager, editor)).toBeNull();
    expect(panel.isDestroyed()).toBe(true);
    expect(panel.marker.isDestroyed()).toBe(true);
    expect(View.instances.has(panel.uri)).toBe(false);
    expect(View.pendingContexts.size).toBe(0);
  });

  it("retains an already adopted live panel and marker when bringing it forward rejects", async () => {
    const panel = await request(manager, editor);
    const previousMarker = panel.marker;
    let adoptedMarker;
    const opening = spyOn(lumine.workspace, "open").and.callFake(async (item) => {
      expect(item).toBe(panel);
      adoptedMarker = item.marker;
      throw new Error("Failed to reveal existing panel");
    });
    const errors = spyOn(manager, "showProviderError").and.callThrough();
    expect(await request(manager, editor)).toBeNull();
    expect(opening).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(panel.isDestroyed()).toBe(false);
    expect(panel.marker).toBe(adoptedMarker);
    expect(adoptedMarker.isDestroyed()).toBe(false);
    expect(previousMarker.isDestroyed()).toBe(true);
    expect(View.instances.get(panel.uri)).toBe(panel);
    expect(manager.pendingPanelMarkers.size).toBe(0);
  });

  it("does not destroy a later reused context when an older opening rejects", async () => {
    const panel = await request(manager, editor);
    let rejectOld;
    let entered;
    const started = new Promise((resolve) => (entered = resolve));
    const opening = spyOn(lumine.workspace, "open").and.callFake(() => {
      entered();
      return new Promise((_resolve, reject) => (rejectOld = reject));
    });
    const errors = spyOn(manager, "showProviderError").and.callThrough();
    const previous = request(manager, editor);
    await started;
    const previousMarker = panel.marker;
    opening.and.resolveTo(panel);
    expect(await request(manager, editor)).toBe(panel);
    const currentMarker = panel.marker;
    rejectOld(new Error("Obsolete opening failed"));
    expect(await previous).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    expect(panel.marker).toBe(currentMarker);
    expect(currentMarker.isDestroyed()).toBe(false);
    expect(previousMarker.isDestroyed()).toBe(true);
    expect(panel.isDestroyed()).toBe(false);
  });

  it("preserves a replacement pending context while retiring only the failed request's marker", async () => {
    let uri, originalMarker, replacement;
    spyOn(lumine.workspace, "open").and.callFake(async (openingURI) => {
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
    expect(await request(manager, editor)).toBeNull();
    expect(View.pendingContexts.get(uri)).toBe(replacement);
    expect(replacement.marker.isDestroyed()).toBe(false);
    expect(originalMarker.isDestroyed()).toBe(true);
  });
});
