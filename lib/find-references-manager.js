const {
  CompositeDisposable,
  Disposable,
  Emitter,
  Range,
  ServiceSelection,
  SourceRequest,
} = require("lumine");
const viewLoader = new (require("./view-loader"))();
const viewURI = require("./view-uri");
let ReferencesView;

function loadedView() {
  return ReferencesView ?? require.cache[require.resolve("./references-view.jsx")]?.exports;
}

// How long after the user last typed before the highlight debounce returns to
// the configured delay.
const TYPING_DELAY = 1000;

module.exports = class FindReferencesManager {
  constructor() {
    this.editor = null;
    this.providers = [];
    this.isTyping = false;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    const refreshOrder = () => {
      for (const view of loadedView()?.instances.values() ?? [])
        if (view.manager === this) void view.refreshOrder();
    };
    let orderSubscription;
    this.sorting = new ServiceSelection({
      onDidChange(service) {
        orderSubscription?.dispose();
        orderSubscription = service?.onDidChange(refreshOrder, { project: true });
        refreshOrder();
      },
    });
    this.subscriptions.add(this.sorting, new Disposable(() => orderSubscription?.dispose()));
    this.editorSubscriptions = null;
    this.markerLayersForEditors = new Map();
    this.layerDecorationsForEditors = new Map();
    this.highlightedEditors = new Set();
    this.errorNotification = null;
    this.cursorMoveTimer = null;
    this.typingTimer = null;
    this.highlightRequest = null;
    this.disposed = false;
    this.panelRequests = new Map();
    this.pendingPanelMarkers = new Set();
    this.resultProviders = new WeakMap();
    this.onCursorMove = this.onCursorMove.bind(this);

    this.subscriptions.add(
      lumine.workspace.addOpener((uri) => {
        if (!uri.startsWith(viewURI)) return;
        const View = loadedView();
        if (!View) return this.openReferencesView(uri);
        if (!this.disposed && View.hasContext(uri)) {
          return new View(uri);
        }
      }),
      lumine.workspace.observeActiveTextEditor((editor) => {
        this.updateCurrentEditor(editor ?? null);
      }),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "find-references:highlight": {
          description: "Mark every reference to the symbol under the cursor.",
          isAvailable: (event) => {
            const editor = this.commandEditor(event);
            return Boolean(editor && editor.getGrammar?.() !== lumine.grammars.nullGrammar);
          },
          didDispatch: (event) => this.requestReferencesUnderCursor(true, event),
        },
        "find-references:show-panel": {
          description: "List every reference to the symbol under the cursor in a panel.",
          isAvailable: (event) => {
            const editor = this.commandEditor(event);
            return Boolean(editor && editor.getGrammar?.() !== lumine.grammars.nullGrammar);
          },
          didDispatch: (event) => this.requestReferencesForPanel(event),
        },
      }),
      lumine.config.observe("find-references.autoHighlight", (value) => {
        const previous = this.autoHighlight;
        this.autoHighlight = value;
        if (previous !== undefined && previous !== value) this.onCursorMove();
      }),
      lumine.config.observe("find-references.delay", (value) => {
        this.delay = value;
      }),
      lumine.config.observe("find-references.skipCurrentReference", (value) => {
        this.skipCurrentReference = value;
      }),
      lumine.config.observe("find-references.ignoreThreshold", (value) => {
        this.ignoreThreshold = value;
      }),
      lumine.config.observe("find-references.splitDirection", (value) => {
        this.splitDirection = value;
      }),
    );
  }

  dispose() {
    this.disposed = true;
    for (const marker of this.pendingPanelMarkers) marker.destroy();
    this.pendingPanelMarkers.clear();
    this.cancelHighlightRequest();
    for (const request of this.panelRequests.values()) request.dispose();
    this.panelRequests.clear();
    clearTimeout(this.cursorMoveTimer);
    clearTimeout(this.typingTimer);
    this.editorSubscriptions?.dispose();
    this.editorSubscriptions = null;
    const View = loadedView();
    for (const item of View?.instances.values() ?? []) {
      if (item.manager !== this) continue;
      const pane = lumine.workspace.paneForItem(item);
      if (pane) pane.destroyItem(item, true);
      else item.destroy();
    }
    for (const [uri, context] of View?.pendingContexts ?? []) {
      if (context.manager !== this) continue;
      View.pendingContexts.delete(uri);
      if (!context.marker.isDestroyed()) context.marker.destroy();
    }
    for (const layer of this.markerLayersForEditors.values()) {
      if (!layer.isDestroyed()) layer.destroy();
    }
    this.markerLayersForEditors.clear();
    this.layerDecorationsForEditors.clear();
    this.highlightedEditors.clear();
    this.subscriptions.dispose();
    this.emitter.dispose();
  }

  // PROVIDERS

  addProvider(provider) {
    this.providers.push(provider);
    return new Disposable(() => {
      const index = this.providers.indexOf(provider);
      if (index > -1) this.providers.splice(index, 1);
    });
  }

  getProviderForEditor(editor, current = () => true) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return null;
    const providers = this.providers.slice();
    const available = (provider) =>
      !this.disposed && current() && this.providers.includes(provider);
    const select = (start = 0) => {
      for (let index = start; index < providers.length; index++) {
        if (!current()) return null;
        const provider = providers[index];
        if (!available(provider)) continue;
        const supported = provider.isEditorSupported(editor);
        if (typeof supported?.then === "function")
          return Promise.resolve(supported).then((eligible) =>
            eligible && available(provider) ? provider : select(index + 1),
          );
        if (supported && available(provider)) return provider;
      }
      return null;
    };
    return select();
  }

  // THE `find-references.markers` SERVICE SURFACE

  onDidChangeMarkers(callback) {
    return this.emitter.on("did-change-markers", callback);
  }

  getMarkersForEditor(editor) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return [];
    const layer = this.markerLayersForEditors.get(editor);
    return layer && !layer.isDestroyed() ? layer.getMarkers() : [];
  }

  // EDITOR MANAGEMENT

  updateCurrentEditor(editor) {
    if (editor === this.editor) return;

    clearTimeout(this.cursorMoveTimer);
    clearTimeout(this.typingTimer);
    this.cancelHighlightRequest();
    this.isTyping = false;
    this.editorSubscriptions?.dispose();
    this.editorSubscriptions = null;
    this.editor = null;

    if (!editor || !lumine.workspace.isTextEditor(editor)) {
      this.clearAllHighlights();
      return;
    }

    this.editor = editor;
    this.editorSubscriptions = new CompositeDisposable(
      editor.onDidChangeSelectionSet(this.onCursorMove),
      editor.onDidChangePath(() => {
        this.clearAllHighlights();
        this.onCursorMove();
      }),
      editor.onDidChangeGrammar(() => {
        this.clearAllHighlights();
        this.onCursorMove();
      }),
      editor.getBuffer().onDidChange(() => {
        this.isTyping = true;
        clearTimeout(this.typingTimer);
        this.typingTimer = setTimeout(() => {
          this.isTyping = false;
        }, TYPING_DELAY);
        this.clearAllHighlights();
        this.onCursorMove();
      }),
    );
    this.onCursorMove();
  }

  onCursorMove() {
    clearTimeout(this.cursorMoveTimer);
    this.cancelHighlightRequest();

    if (
      !this.autoHighlight ||
      !this.editor ||
      this.editor.isDestroyed() ||
      this.editor.getGrammar?.() === lumine.grammars.nullGrammar ||
      !this.getCursorPositionForEditor(this.editor)
    ) {
      this.clearAllHighlights();
      return;
    }

    // Keep the previous result visible while the next lookup is debounced and
    // in flight. Moving within one reference should not make it blink.
    this.cursorMoveTimer = setTimeout(
      () => this.requestReferencesUnderCursor(),
      // When the user is typing, wait at least as long as the typing window.
      this.isTyping ? TYPING_DELAY : this.delay,
    );
  }

  cancelHighlightRequest() {
    const request = this.highlightRequest;
    this.highlightRequest = null;
    request?.dispose();
  }

  // FIND REFERENCES

  // Resolves to `{ symbolName, references }` with every reference range
  // upgraded to a `Range`, or `null` when no provider can serve the request.
  // Provider rejections surface as a single persistent error notification.
  async findReferencesAtPosition(
    editor,
    position,
    { forHighlight = false, notifyUnavailable = !forHighlight, sourceRequest } = {},
  ) {
    if (this.disposed || editor.getGrammar?.() === lumine.grammars.nullGrammar) return null;
    // Keep the previous markers while a panel looks up the same editor.
    if (!forHighlight && this.highlightRequest?.editor === editor) this.cancelHighlightRequest();
    const request = sourceRequest ?? new SourceRequest(editor, this.subscriptions);
    const current = () => !this.disposed && request.current();
    let result, provider;
    try {
      try {
        const candidate = this.getProviderForEditor(editor, current);
        provider =
          typeof candidate?.then === "function" ? await request.wait(candidate) : candidate;
        if (!provider || !current()) {
          if (!provider && current() && notifyUnavailable)
            lumine.notifications.addWarning("No reference provider is available for this file.");
          return null;
        }
        result = await request.wait(
          provider.findReferences(editor, position, {
            signal: request.signal,
            intent: forHighlight ? "highlight" : "panel",
          }),
        );
      } catch (error) {
        if (current() && (!provider || this.providers.includes(provider)))
          this.showProviderError(error);
        return null;
      }
      if (!result || !current() || !this.providers.includes(provider)) return null;
      const normalized = {
        symbolName: result.symbolName ?? null,
        references: (result.references ?? []).map((reference) => ({
          ...reference,
          range: Range.fromObject(reference.range),
        })),
      };
      this.resultProviders.set(normalized, provider);
      return normalized;
    } finally {
      if (!sourceRequest) request.dispose();
    }
  }

  commandEditor(event) {
    if (event)
      return lumine.workspace.getTextEditorForElement(event.target, { includeMini: false }) ?? null;
    return lumine.workspace.getActiveEmbeddedTextEditor() ?? this.editor;
  }

  async requestReferencesUnderCursor(force = false, event) {
    if (this.disposed) return;
    clearTimeout(this.cursorMoveTimer);
    const activeEditor = this.editor;
    const editor = force ? this.commandEditor(event) : activeEditor;
    if (!editor || editor.isDestroyed()) return;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const position = this.getCursorPositionForEditor(editor);
    if (!position) {
      if (force) lumine.notifications.addWarning("Finding references requires a single cursor.");
      return;
    }
    if (!force && !this.autoHighlight) return;
    this.cancelHighlightRequest();
    const request = new SourceRequest(editor, this.subscriptions);
    this.highlightRequest = request;
    try {
      const result = await this.findReferencesAtPosition(editor, position, {
        forHighlight: true,
        notifyUnavailable: force,
        sourceRequest: request,
      });
      if (
        this.disposed ||
        this.highlightRequest !== request ||
        activeEditor !== this.editor ||
        !request.current() ||
        !position.isEqual(this.getCursorPositionForEditor(editor))
      )
        return;
      if (result) this.highlightReferencesInVisibleEditors(result.references, force);
      else this.clearAllHighlights();
    } finally {
      if (this.highlightRequest === request) this.highlightRequest = null;
      request.dispose();
    }
  }

  highlightReferencesInVisibleEditors(references, force) {
    const referencesByPath = new Map();
    for (const reference of references) {
      let list = referencesByPath.get(reference.path);
      if (!list) referencesByPath.set(reference.path, (list = []));
      list.push(reference);
    }
    const visibleEditors = new Set(this.getVisibleEditors());
    for (const editor of this.highlightedEditors) {
      if (!visibleEditors.has(editor)) this.clearHighlight(editor);
    }
    for (const editor of visibleEditors) {
      this.highlightReferences(editor, referencesByPath.get(editor.getPath()) ?? [], force);
    }
  }

  highlightReferences(editor, references, force) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) {
      this.clearHighlight(editor);
      return;
    }
    const ranges = [];
    const seen = new Set();

    if (this.autoHighlight || force) {
      const cursorPosition = editor.getLastCursor().getBufferPosition();
      const lines = editor.getLineCount();
      for (const { range } of references) {
        const key = range.toString();
        if (seen.has(key)) continue;
        if (this.skipCurrentReference && range.containsPoint(cursorPosition)) continue;
        seen.add(key);
        ranges.push(range);
        // More unique ranges cannot bring an overloaded result back under
        // the threshold. Stop before constructing any marker layer.
        if (this.ignoreThreshold > 0 && ranges.length / lines >= this.ignoreThreshold)
          return this.clearHighlight(editor);
      }
    }

    if (!ranges.length) return this.clearHighlight(editor);
    const layer = this.getOrCreateMarkerLayerForEditor(editor);
    if (layer.isDestroyed()) return;
    const markers = layer.getMarkers();
    if (
      markers.length === ranges.length &&
      markers.every((marker) => seen.has(marker.getBufferRange().toString()))
    )
      return;

    layer.clear();
    for (const range of ranges) layer.markBufferRange(range);
    this.highlightedEditors.add(editor);
    this.emitter.emit("did-change-markers");
  }

  clearAllHighlights() {
    // Typing invalidates only live highlights, regardless of how many
    // other open tabs once showed references.
    for (const editor of this.highlightedEditors) this.clearHighlight(editor);
  }

  clearHighlight(editor) {
    if (!this.highlightedEditors.delete(editor)) return;
    const layer = this.markerLayersForEditors.get(editor);
    if (!layer || layer.isDestroyed() || layer.getMarkerCount() === 0) return;
    layer.clear();
    this.emitter.emit("did-change-markers");
  }

  getOrCreateMarkerLayerForEditor(editor) {
    let layer = this.markerLayersForEditors.get(editor);
    if (!layer || layer.isDestroyed()) {
      layer = editor.addMarkerLayer();
      const decoration = editor.decorateMarkerLayer(layer, {
        type: "highlight",
        class: "find-references-reference",
      });
      this.markerLayersForEditors.set(editor, layer);
      this.layerDecorationsForEditors.set(editor, decoration);
      const removal = editor.onDidDestroy(() => {
        this.highlightedEditors.delete(editor);
        this.markerLayersForEditors.delete(editor);
        this.layerDecorationsForEditors.delete(editor);
        removal.dispose();
        grammarChange.dispose();
        this.subscriptions.remove(removal);
        this.subscriptions.remove(grammarChange);
      });
      const grammarChange = editor.onDidChangeGrammar(() => {
        if (editor.getGrammar?.() === lumine.grammars.nullGrammar) this.clearHighlight(editor);
      });
      this.subscriptions.add(removal, grammarChange);
    }
    return layer;
  }

  // RESULTS PANEL

  panelPresentation(editor, event) {
    const workspace = lumine.workspace;
    let item = editor;
    let pane = workspace.paneForItem(editor);
    if (!pane) {
      const context =
        event?.context ?? workspace.resolveCommandContext(event?.target ?? editor.getElement());
      if (context.embeddedEditor !== editor || !context.documentItem) return null;
      item = context.documentItem;
      pane = workspace.paneForItem(item);
    }
    const window = pane?.getContainer()?.getWindow();
    return window ? { item, pane, window } : null;
  }

  startPanelRequest(editor, event) {
    const presentation = this.panelPresentation(editor, event);
    const request = new SourceRequest(editor, this.subscriptions, presentation);
    const target = presentation?.window ?? editor;
    const previous = this.panelRequests.get(target);
    this.panelRequests.set(target, request);
    previous?.dispose();
    return request;
  }

  finishPanelRequest(request) {
    const target = request.presentation?.window ?? request.editor;
    if (this.panelRequests.get(target) === request) this.panelRequests.delete(target);
    request.dispose();
  }

  async requestReferencesForPanel(event) {
    if (this.disposed) return;
    const editor = this.commandEditor(event);
    if (!editor || editor.isDestroyed()) return;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const position = this.getCursorPositionForEditor(editor);
    if (!position) {
      lumine.notifications.addWarning("Finding references requires a single cursor.");
      return;
    }
    if (editor === this.editor) clearTimeout(this.cursorMoveTimer);
    const sourceRequest = this.startPanelRequest(editor, event);
    try {
      const result = await this.findReferencesAtPosition(editor, position, { sourceRequest });
      // With no new references to show, keep the previous results.
      if (!result || !sourceRequest.current()) return;
      const marker = editor.markBufferRange(new Range(position, position), {
        invalidate: "surround",
      });
      return await this.showReferencesPanel({ result, editor, marker, sourceRequest });
    } finally {
      this.finishPanelRequest(sourceRequest);
    }
  }

  loadView() {
    return viewLoader.load();
  }

  async openReferencesView(uri) {
    if (this.disposed) return;
    const View = await this.loadView();
    if (this.disposed || !View.hasContext(uri)) return;
    ReferencesView = View;
    return new View(uri);
  }

  reusablePanel(View, window) {
    if (!window) return;
    const workspace = lumine.workspace;
    const byPane = new Map();
    for (const item of View.instances.values()) {
      if (item.manager !== this || !item.overridable || item.isDestroyed()) continue;
      const pane = workspace.paneForItem(item);
      if (pane?.getContainer()?.getWindow() !== window) continue;
      let candidates = byPane.get(pane);
      if (!candidates) byPane.set(pane, (candidates = new Set()));
      candidates.add(item);
    }
    if (!byPane.size) return;
    // Unpinning or moving a panel may leave several reusable results. Only
    // then do we need layout order, which can differ from creation order.
    const pane =
      byPane.size === 1
        ? byPane.keys().next().value
        : workspace.getPanes().find((candidate) => byPane.has(candidate));
    const candidates = byPane.get(pane);
    if (!candidates) return;
    return candidates.size === 1
      ? candidates.values().next().value
      : pane.getItems().find((item) => candidates.has(item));
  }

  async retireOpening({ View, uri, context }) {
    if (View.pendingContexts.get(uri) === context) View.pendingContexts.delete(uri);
    const item = View.instances.get(uri);
    if (item?.manager !== this || item.marker !== context.marker) return;
    const pane = lumine.workspace.paneForItem(item);
    if (pane) {
      // Another lookup can adopt the tab while a close listener is waiting.
      await pane.destroyItem(item, true, { canDestroy: () => item.marker === context.marker });
    } else await item.destroy();
  }

  async showReferencesPanel({ result, editor, marker, sourceRequest }) {
    if (
      this.disposed ||
      editor.isDestroyed() ||
      editor.getGrammar?.() === lumine.grammars.nullGrammar
    ) {
      if (!marker.isDestroyed()) marker.destroy();
      return;
    }
    const request = sourceRequest ?? this.startPanelRequest(editor);
    const workspace = lumine.workspace;
    const pane = request.presentation?.pane ?? workspace.paneForItem(editor);
    const window = request.presentation?.window ?? pane?.getContainer()?.getWindow();
    const provider = this.resultProviders.get(result);
    let adopted = false;
    let opening;
    this.pendingPanelMarkers.add(marker);
    const current = () =>
      !this.disposed &&
      !marker.isDestroyed() &&
      request.current() &&
      (!provider || this.providers.includes(provider)) &&
      (request.presentation || lumine.workspace.paneForItem(editor) === pane);
    try {
      if (!current()) return;
      const View = await request.wait(this.loadView());
      if (!current()) return;
      ReferencesView = View;
      const panelToReuse = this.reusablePanel(View, window);
      const uri = panelToReuse ? panelToReuse.uri : ReferencesView.nextUri();

      // The view may not exist yet, so store context values it can pick up when
      // it instantiates.
      const context = {
        manager: this,
        editor,
        window,
        marker,
        references: result.references,
        symbolName: result.symbolName,
      };
      if (!panelToReuse) opening = { View, uri, context };
      ReferencesView.setReferences(uri, context);
      adopted = Boolean(panelToReuse);

      // A reused panel picks up the changes and re-renders; just bring it to
      // the front.
      if (panelToReuse) {
        const revealed = await request.wait(
          workspace.open(panelToReuse, { signal: request.signal }),
        );
        return current() && revealed === panelToReuse && panelToReuse.marker === marker
          ? revealed
          : null;
      }

      const split = this.splitDirection === "none" ? undefined : this.splitDirection;
      const item = await request.wait(
        lumine.workspace.open(uri, {
          searchAllPanes: true,
          split,
          pane,
          signal: request.signal,
        }),
      );
      if (!current()) return null;
      adopted = Boolean(
        item &&
        View.instances.get(uri) === item &&
        item.marker === marker &&
        workspace.paneForItem(item),
      );
      return adopted ? item : null;
    } catch (error) {
      if (current()) this.showProviderError(error);
      return null;
    } finally {
      this.pendingPanelMarkers.delete(marker);
      if (opening && !adopted) {
        try {
          await this.retireOpening(opening);
        } catch (cleanupError) {
          console.error(
            "find-references: failed to retire the unclaimed results view",
            cleanupError,
          );
        }
      }
      if (!sourceRequest) this.finishPanelRequest(request);
      if (!adopted && !marker.isDestroyed()) marker.destroy();
    }
  }

  // UTIL

  getCursorPositionForEditor(editor) {
    return editor.getCursorCount() === 1 ? editor.getCursorBufferPosition() : null;
  }

  getVisibleEditors() {
    const editors = [];
    for (const pane of lumine.workspace.getPanes()) {
      const item = pane.getActiveItem();
      if (lumine.workspace.isTextEditor(item)) editors.push(item);
    }
    return editors;
  }

  showProviderError(error) {
    if (this.errorNotification && !this.errorNotification.isDismissed()) return;
    this.errorNotification = lumine.notifications.addError(
      "find-references: the reference request failed",
      {
        detail: error?.message ?? String(error),
        persistent: true,
      },
    );
  }
};
