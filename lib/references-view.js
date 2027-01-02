const {
  AnimationFrame,
  ListViewport,
  CompositeDisposable,
  Emitter,
  SourceRequest,
  TextBuffer,
} = require("lumine");
const etch = require("@lumine-code/etch");
const { dom } = etch;
// The renderer owns this package's Etch scheduler; initialize it before the
// first view renders, while highlight-only sessions never need to load Etch.
etch.setScheduler(lumine.views);
const Path = require("path");

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// The display path of a reference: relative to its project root, with the root
// folder name prepended when the project has more than one root.
function displayPath(filePath) {
  const [projectPath, relativePath] = lumine.project.relativizePath(filePath);
  if (projectPath && lumine.project.getPaths().length > 1) {
    return Path.join(Path.basename(projectPath), relativePath);
  }
  return relativePath;
}

function descendsFrom(filePath, projectPath) {
  const relative = Path.relative(projectPath, filePath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${Path.sep}`) &&
    !Path.isAbsolute(relative)
  );
}

// Results open on the opposite side of the panel's own split so the panel and
// the source keep facing each other.
function getOppositeSplit(split) {
  return { left: "right", right: "left", up: "down", down: "up" }[split];
}

// One reference: the 1-based line number and a preview of the buffer line with
// the matched segment highlighted.
const linePreview = require("./line-preview");

class ReferenceRowView {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
  }

  update(props) {
    this.props = props;
    return etch.update(this);
  }

  render() {
    const { reference, filePath, navigationIndex, isSelected, bufferCache } = this.props;
    const { range } = reference;
    const preview = linePreview(bufferCache.get(filePath), range.start.row, range.start.column);
    const line = preview.text;
    let before = preview.prefix + line + preview.suffix;
    let middle = "";
    let after = "";
    if (range.start.row === range.end.row) {
      const start = Math.max(0, range.start.column - preview.startColumn);
      const end = Math.max(start, range.end.column - preview.startColumn);
      before = preview.prefix + line.slice(0, start);
      middle = line.slice(start, end);
      after = line.slice(end) + preview.suffix;
    }
    return dom(
      "li",
      {
        className: `list-item match-row${isSelected ? " selected" : ""}`,
        dataset: { navigationIndex: String(navigationIndex), filePath, range: range.toString() },
      },
      dom("span", { className: "line-number" }, String(range.start.row + 1)),
      dom(
        "span",
        { className: "preview" },
        before,
        dom("span", { className: "match highlight-info" }, middle),
        after,
      ),
    );
  }
}

// One file of the result set: a collapsable header row plus its references.
class ReferenceGroupView {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
    this.updateIcon();
  }

  update(props) {
    this.props = props;
    return etch.update(this);
  }

  writeAfterUpdate() {
    this.updateIcon();
  }

  destroy() {
    this.iconDisposable?.dispose();
    return etch.destroy(this);
  }

  updateIcon() {
    this.iconDisposable?.dispose();
    const icon = this.element?.querySelector(".reference-group-icon");
    if (!icon) return;
    this.iconDisposable = lumine.icons.applyTo(
      icon,
      {
        path: this.props.filePath,
        context: "find-references",
        hints: { directory: false },
      },
      { setData: false },
    );
  }

  render() {
    const { filePath, count, navigationIndex, activeNavigationIndex, isCollapsed } = this.props;
    const selected = navigationIndex === activeNavigationIndex ? " selected" : "";
    const collapsed = isCollapsed ? " collapsed" : "";
    return dom(
      "li",
      { className: `list-nested-item${selected}${collapsed}` },
      dom(
        "div",
        {
          className: "list-item path-row",
          dataset: { navigationIndex: String(navigationIndex), filePath },
        },
        dom("span", { className: "reference-group-icon" }),
        dom("span", { className: "path-name bright" }, displayPath(filePath)),
        dom(
          "span",
          { className: "path-match-number" },
          "(",
          pluralize(count, "match", "matches"),
          ")",
        ),
      ),
    );
  }
}

let nextPanelId = 1;

// The dockable results panel: references grouped by file, live-refreshed while
// the position that triggered them stays logically trackable.
module.exports = class ReferencesView {
  // Base URI; each instance appends `/1`, `/2`, … so lookups can open in
  // separate panels.
  static URI = require("./view-uri");

  // Context values for panels that have not been instantiated yet.
  static pendingContexts = new Map();

  // Live instances by URI.
  static instances = new Map();

  static nextUri() {
    return `${ReferencesView.URI}/${nextPanelId++}`;
  }

  static hasContext(uri) {
    return ReferencesView.pendingContexts.has(uri);
  }

  static setReferences(uri, context) {
    const instance = ReferencesView.instances.get(uri);
    if (instance) {
      // The panel exists, so it updates directly; a fresh marker replaces the
      // tracked position.
      instance.cancelRefresh();
      instance.trackMarker(context.marker);
      instance.update(context);
    } else {
      // The panel will exist soon; store the context for its constructor.
      const previous = ReferencesView.pendingContexts.get(uri);
      if (previous && previous.marker !== context.marker && !previous.marker.isDestroyed())
        previous.marker.destroy();
      ReferencesView.pendingContexts.set(uri, context);
    }
  }

  constructor(uri) {
    const context = ReferencesView.pendingContexts.get(uri);
    ReferencesView.pendingContexts.delete(uri);
    if (!context) throw new Error(`No reference results for URI: ${uri}`);
    ReferencesView.instances.set(uri, this);

    this.uri = uri;
    this.manager = context.manager;
    this.editor = context.editor;
    this.previewWindow =
      context.window ?? lumine.workspace.paneForItem(this.editor)?.getContainer()?.getWindow();
    this.references = context.references;
    this.symbolName = context.symbolName;

    this.destroyed = false;
    this.revision = 0;
    this.refreshRequest = null;
    this.referenceOpen = null;
    // Whether the next lookup may reuse this panel; toggled by the pin button.
    this.overridable = context.presentationState?.overridable ?? true;
    this.activeNavigationIndex = context.presentationState?.activeNavigationIndex ?? -1;
    this.lastNavigationIndex = -1;
    this.collapsedIndices = new Set(context.presentationState?.collapsedIndices || []);
    this.pendingScrollTop = context.presentationState?.scrollTop;
    this.indexToReferenceMap = new Map();
    this.previewStyle = { fontFamily: "" };
    this.ignoredNames = null;
    this.splitDirection = "none";
    this.marker = null;
    this.markerSubscriptions = null;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();

    // These observers run synchronously on subscribe, so they must precede the
    // first grouping and render.
    this.subscriptions.add(
      lumine.config.observe("core.ignoredNames", () => {
        this.ignoredNames = lumine.project.compileIgnoredNames();
        if (!this.element) return;
        this.update({ references: this.references.slice() });
      }),
      lumine.config.observe("find-references.splitDirection", (value) => {
        this.splitDirection = value;
      }),
      lumine.config.observe("editor.fontFamily", (fontFamily) => {
        this.previewStyle = { fontFamily };
        if (this.element) etch.update(this);
      }),
    );

    this.filterAndGroupReferences();
    this.replaceBufferCache();

    etch.initialize(this);
    this.viewport = new ListViewport(this.refs.results, this.refs.rows, {
      key: (row) => row.navigationIndex,
      mount: (row) => this.mountRow(row),
      pinned: () => [this.activeNavigationIndex],
      afterRender: () => this.queueWindowPreviews(),
    });
    this.subscriptions.add(this.viewport);
    this.projectRows();
    void this.refreshOrder();
    this.element.addEventListener("focus", () => this.focus());
    if (this.pendingScrollTop !== undefined) {
      this.initialScrollFrame = new AnimationFrame();
      this.subscriptions.add(this.initialScrollFrame);
      this.didAttachToWindow();
    }

    this.trackMarker(context.marker);
    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.scrollNavigation = lumine.scrollbars.bindNavigation(this.refs.results, {
        wheel: true,
        onScroll: () => this.viewport.update(),
        stepsOnly: true,
      });
      this.subscriptions.add(this.scrollNavigation);
    }
    this.subscriptions.add(
      lumine.workspace.observeTextEditorBuffers((buffer, getEditor) => {
        const editor = getEditor();
        if (!editor) return;
        if (this.cacheOwner.owned.delete(buffer) && !buffer.isDestroyed()) {
          // Core counts retains as editors when deciding save prompts. Once
          // adopted, this becomes a borrowed buffer rather than an extra hold.
          buffer.release();
        }
        return new CompositeDisposable(
          // This subscribes to the shared language mode while filtering syntax
          // size transitions. The active split need not be the lookup's origin.
          editor.onDidChangeGrammar(() => {
            if (this.destroyed || !getEditor()) return;
            if (this.editor.getBuffer() === buffer) {
              if (this.editor.isDestroyed()) return;
              if (this.editor.getGrammar() === lumine.grammars.nullGrammar)
                this.update({ references: [] });
              else this.refresh();
            } else if (this.paths.has(buffer.getPath())) {
              this.replaceBufferCache();
              this.completeBufferCache();
              etch.update(this);
            }
          }),
          buffer.onDidStopChanging(() => {
            if (!this.destroyed && this.paths.has(buffer.getPath()) && getEditor()) this.refresh();
          }),
        );
      }),
      lumine.commands.add(this.element, {
        ...lumine.scrollbars.navigationCommands(() => this.refs.results, {
          "core:move-up": () => this.moveBy(-1),
          "core:move-down": () => this.moveBy(1),
          "core:move-left": () => this.collapseActive(true),
          "core:move-right": () => this.collapseActive(false),
          "core:move-to-top": () => this.moveTo(this.viewport.items[0]?.navigationIndex ?? -1),
          "core:move-to-bottom": () => this.moveTo(this.lastNavigationIndex),
        }),
        "core:confirm": (event) => {
          event.stopPropagation();
          return this.confirmActive();
        },
        "core:copy": () => this.copyActiveLine(),
      }),
    );

    this.element.addEventListener("mousedown", (event) => this.handleClick(event));

    this.completeBufferCache();
  }

  // Follow a new position marker, releasing (and destroying) the previous one.
  trackMarker(marker) {
    if (marker === this.marker) return;
    this.revision++;
    this.referenceOpen?.abort();
    this.markerSubscriptions?.dispose();
    if (this.marker && !this.marker.isDestroyed()) this.marker.destroy();
    this.marker = marker;
    this.markerSubscriptions = new CompositeDisposable(
      // Once the marker is invalidated, an edit has surrounded the position
      // that triggered this panel, so the results cannot refresh any more and
      // the panel closes.
      marker.onDidChange(() => {
        if (!marker.isValid()) this.close();
      }),
      marker.onDidDestroy(() => this.close()),
    );
  }

  async update({ editor = this.editor, references, symbolName }) {
    if (this.destroyed) return;
    const navigation = this.referenceOpen;
    const sourceChanged = editor !== this.editor;
    const referencesChanged = references && references !== this.references;
    let changed = sourceChanged || referencesChanged;
    this.editor = editor;
    if (referencesChanged) {
      this.revision++;
      this.references = references;
      this.filterAndGroupReferences();
      this.indexToReferenceMap.clear();
      this.collapsedIndices.clear();
      this.activeNavigationIndex = -1;
      void this.refreshOrder();
    }
    if (changed) {
      this.replaceBufferCache();
      this.completeBufferCache();
    }
    if (symbolName && symbolName !== this.symbolName) {
      this.revision++;
      this.symbolName = symbolName;
      this.emitter.emit("did-change-title");
      changed = true;
    }
    if (changed) {
      navigation?.abort();
      return etch.update(this);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.orderRequest?.abort();
    this.referenceOpen?.abort();
    this.cancelRefresh();
    this.retireBufferCache(this.cacheOwner);
    ReferencesView.instances.delete(this.uri);
    this.markerSubscriptions?.dispose();
    if (this.marker && !this.marker.isDestroyed()) this.marker.destroy();
    this.subscriptions.dispose();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    return this.virtualNode ? etch.destroy(this) : Promise.resolve();
  }

  close() {
    if (this.destroyed) return;
    this.referenceOpen?.abort();
    this.cancelRefresh();
    const pane = lumine.workspace.paneForItem(this);
    if (pane) {
      const marker = this.marker;
      return pane.destroyItem(this, true, { canDestroy: () => this.marker === marker });
    } else {
      return this.destroy();
    }
  }

  // PANE ITEM PROTOCOL

  // Deliberately no serialize(): this result is valid only while its provider,
  // source editor, and tracked position marker are alive. "Keep results"
  // prevents reuse during this session; it does not turn the result into a
  // restorable snapshot.

  getTitle() {
    return `References: ${this.symbolName ?? "?"}`;
  }

  canCopy() {
    return false;
  }

  getSingletonKey() {
    return this.getURI();
  }

  getPaneItemRevision() {
    return this.revision;
  }

  restoreInitialScroll() {
    if (!this.destroyed && this.element.isConnected && this.pendingScrollTop !== undefined) {
      this.initialScrollFrame.cancel();
      this.refs.results.scrollTop = this.pendingScrollTop;
      this.viewport.update();
      this.pendingScrollTop = undefined;
    }
  }

  didAttachToWindow({ window } = {}) {
    if (this.destroyed) return;
    if (window && this.previewWindow !== window) this.bindPreviewWindow(window);
    if (this.pendingScrollTop === undefined) return;
    this.initialScrollFrame.schedule(this.element.ownerDocument.defaultView, () =>
      this.restoreInitialScroll(),
    );
  }

  focus() {
    if (this.destroyed) return;
    this.restoreInitialScroll();
    this.refs.results.focus();
  }

  isDestroyed() {
    return this.destroyed;
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  getIconName() {
    return "search";
  }

  getURI() {
    return this.uri;
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  // RESULT SET

  // Group the references by file, dropping everything outside the project or
  // inside ignored paths.
  filterAndGroupReferences() {
    const projectPaths = lumine.project.getPaths();
    const groups = new Map();
    const paths = new Set();
    const excluded = new Set();
    for (const reference of this.references) {
      const { path } = reference;
      if (!path || excluded.has(path)) continue;
      let group = groups.get(path);
      if (!group) {
        if (
          !projectPaths.some((projectPath) => descendsFrom(path, projectPath)) ||
          this.isPathIgnored(path)
        ) {
          excluded.add(path);
          continue;
        }
        paths.add(path);
        groups.set(path, (group = []));
      }
      group.push(reference);
    }
    this.groupedReferences = groups;
    this.paths = paths;
    // Keep navigation and fold IDs independent of the order on screen.
    this.headers = new Map();
    let index = 0;
    for (const [file, references] of groups) {
      this.headers.set(file, index);
      index += references.length + 1;
    }
    this.referenceCount = index - groups.size;
    this.projectionDirty = true;
  }

  async refreshOrder() {
    this.orderRequest?.abort();
    const service = this.manager?.sorting?.current;
    if (this.destroyed || this.paths.size < 2 || (!service && !this.orderRequest)) return;
    const request = (this.orderRequest = new AbortController());
    const paths = [...this.paths];
    try {
      const order = service
        ? await service.sortProjectPaths(paths, { signal: request.signal })
        : paths;
      if (request.signal.aborted || service !== this.manager?.sorting?.current) return;
      const groups = this.groupedReferences;
      const previous = groups.keys();
      if (order.every((file) => previous.next().value === file)) return;
      this.groupedReferences = new Map(order.map((file) => [file, groups.get(file)]));
      if (this.viewport) {
        this.projectRows();
        const active = this.viewport.positions.get(this.activeNavigationIndex);
        if (active != null && this.element.contains(this.element.ownerDocument.activeElement))
          this.viewport.reveal(active);
      }
    } catch (error) {
      if (!request.signal.aborted) console.error("Unable to sort references", error);
    }
  }

  isPathIgnored(filePath) {
    const [projectPath, relativePath] = lumine.project.relativizePath(filePath);
    return Boolean(projectPath && relativePath && this.ignoredNames.matches(relativePath));
  }

  // Providers position references against the current project state, including
  // unsaved changes, so previews must reuse the buffers already open in the
  // workspace before loading anything from disk.
  openPreviewBuffer(filePath, window) {
    const workspace = lumine.workspace;
    const origin = this.editor;
    let editor;
    if (origin && !origin.isDestroyed() && origin.getPath() === filePath) {
      editor = origin;
    } else {
      editor = workspace.getTextEditorForPath(filePath, { exact: true, window });
    }
    if (!editor) return undefined;
    return editor.getGrammar?.() === lumine.grammars.nullGrammar ? null : editor.getBuffer();
  }

  buildOpenBufferCache() {
    const cache = new Map();
    if (this.paths.size > 64) return cache;
    for (const path of this.paths) {
      const buffer = this.openPreviewBuffer(path, this.previewWindow);
      if (buffer !== undefined) cache.set(path, buffer);
    }
    return cache;
  }

  bindPreviewWindow(window) {
    this.previewWindow = window;
    const owner = this.cacheOwner;
    owner.window = window;
    for (const path of this.paths.size > 64 ? [...owner.cache.keys()] : this.paths) {
      const current = owner.cache.get(path);
      const live = this.openPreviewBuffer(path, window);
      if (live === current || (live === undefined && owner.owned.has(current))) continue;
      if (live === undefined) owner.cache.delete(path);
      else owner.cache.set(path, live);
      if (owner.owned.delete(current) && !current.isDestroyed()) current.release();
    }
    // The disk load is independent of the window. Its completion will look
    // up live editors in the new window without restarting the load.
    this.completeBufferCache();
    this.previewsDirty = true;
    return etch.update(this);
  }

  replaceBufferCache() {
    const previous = this.cacheOwner;
    this.previewsDirty = true;
    this.bufferCache = this.buildOpenBufferCache();
    this.cacheOwner = {
      cache: this.bufferCache,
      window: this.previewWindow,
      owned: new Set(),
      pending: new Map(),
      retired: false,
    };
    this.retireBufferCache(previous);
  }

  retireBufferCache(owner) {
    if (!owner || owner.retired) return;
    owner.retired = true;
    owner.cache.clear();
    owner.pending.clear();
    const buffers = [...owner.owned];
    owner.owned.clear();
    for (const buffer of buffers) {
      // A preview can become an editor's buffer. Release only our retain;
      // TextBuffer destroys itself when no holder remains.
      if (!buffer.isDestroyed()) buffer.release();
    }
  }

  isCurrentCache(owner) {
    return !this.destroyed && !owner.retired && this.cacheOwner === owner;
  }

  async loadPreviewBuffer(owner, filePath) {
    let buffer;
    try {
      buffer = await TextBuffer.load(filePath);
    } catch {
      // An unreadable file can still have an open workspace buffer.
    }
    let retained = buffer && !buffer.isDestroyed();
    if (retained) buffer.retain();
    try {
      if (!this.isCurrentCache(owner)) return;
      // The user may have opened this file while its disk preview was loading.
      // Their live buffer, including unsaved changes, takes precedence.
      const borrowed = this.openPreviewBuffer(filePath, owner.window);
      if (borrowed === null) {
        owner.cache.set(filePath, null);
      } else if (borrowed && !borrowed.isDestroyed()) {
        owner.cache.set(filePath, borrowed);
      } else if (retained) {
        if (!owner.owned.has(buffer)) {
          owner.owned.add(buffer);
          retained = false;
        }
        owner.cache.set(filePath, buffer);
      }
    } finally {
      if (retained && !buffer.isDestroyed()) buffer.release();
    }
  }

  // Big cross-project results may contain thousands of files. Bound disk
  // concurrency and owned buffers to the current viewport. A late read
  // belongs to its original cache, even after a source or window change.
  queueWindowPreviews() {
    const owner = this.cacheOwner;
    if (this.paths.size <= 64 || !owner || owner.queued || !this.isCurrentCache(owner)) return;
    owner.queued = true;
    queueMicrotask(() => {
      owner.queued = false;
      if (this.isCurrentCache(owner)) this.loadWindowPreviews(owner);
    });
  }

  loadWindowPreviews(owner) {
    const paths = new Set();
    for (const index of this.viewport.mounted.keys()) {
      const row = this.viewport.items[index];
      if (row.reference && this.paths.has(row.filePath)) paths.add(row.filePath);
    }
    for (const [path, buffer] of owner.cache) {
      if (paths.has(path)) continue;
      owner.cache.delete(path);
      if (owner.owned.delete(buffer) && !buffer.isDestroyed()) buffer.release();
    }
    for (const filePath of paths) {
      if (owner.pending.size >= 4) break;
      if (owner.cache.has(filePath) || owner.pending.has(filePath)) continue;
      const live = this.openPreviewBuffer(filePath, owner.window);
      const ready =
        live === undefined
          ? this.loadPreviewBuffer(owner, filePath)
          : Promise.resolve(owner.cache.set(filePath, live));
      const request = ready
        .then(() => {
          if (!this.isCurrentCache(owner)) return;
          // An unreadable path must not enter an unbounded retry loop.
          if (!owner.cache.has(filePath)) owner.cache.set(filePath, null);
          for (const [index, entry] of this.viewport.mounted)
            if (this.viewport.items[index].filePath === filePath) entry.refreshPreview?.();
        })
        .finally(() => {
          owner.pending.delete(filePath);
          if (this.isCurrentCache(owner)) this.queueWindowPreviews();
        });
      owner.pending.set(filePath, request);
    }
  }

  async completeBufferCache() {
    if (this.paths.size > 64) return this.queueWindowPreviews();
    const owner = this.cacheOwner;
    if (!owner || !this.isCurrentCache(owner)) return;
    const missing = [...this.paths].filter((path) => !owner.cache.has(path));
    if (missing.length === 0) return;
    await Promise.all(
      missing.map((path) => {
        let pending = owner.pending.get(path);
        if (!pending) {
          pending = this.loadPreviewBuffer(owner, path).finally(() => owner.pending.delete(path));
          owner.pending.set(path, pending);
        }
        return pending;
      }),
    );
    if (this.isCurrentCache(owner)) {
      this.previewsDirty = true;
      await etch.update(this);
    }
  }

  cancelRefresh() {
    const request = this.refreshRequest;
    this.refreshRequest = null;
    request?.dispose();
  }

  async refresh() {
    const { editor, marker } = this;
    if (
      this.destroyed ||
      !editor ||
      editor.isDestroyed() ||
      !marker ||
      marker.isDestroyed() ||
      !marker.isValid()
    )
      return;
    const position = marker.getBufferRange().start;
    this.cancelRefresh();
    const request = new SourceRequest(editor, this.subscriptions);
    this.refreshRequest = request;
    try {
      const result = await this.manager.findReferencesAtPosition(editor, position, {
        sourceRequest: request,
      });
      if (
        !result ||
        this.destroyed ||
        this.refreshRequest !== request ||
        !request.current() ||
        this.editor !== editor ||
        this.marker !== marker ||
        marker.isDestroyed() ||
        !marker.isValid() ||
        !marker.getBufferRange().start.isEqual(position)
      )
        return;
      // Providers normally return fresh objects even for an unrelated
      // edit. Keep the reader's folds, selection and position in that
      // case, but refresh previews against the current live buffers.
      if (
        result.symbolName === this.symbolName &&
        result.references.length === this.references.length &&
        result.references.every(
          ({ path, range }, index) =>
            path === this.references[index].path && range.isEqual(this.references[index].range),
        )
      ) {
        await this.bindPreviewWindow(this.previewWindow);
      } else await this.update(result);
    } finally {
      if (this.refreshRequest === request) this.refreshRequest = null;
      request.dispose();
    }
  }

  // NAVIGATION

  elementAtIndex(index) {
    return this.element.querySelector(`[data-navigation-index="${index}"]`);
  }

  get activeElement() {
    if (this.activeNavigationIndex < 0) return null;
    return this.elementAtIndex(this.activeNavigationIndex);
  }

  mountRow(row) {
    const { navigationIndex, filePath, reference } = row;
    const active = this.activeNavigationIndex;
    if (!reference) {
      const header = new ReferenceGroupView({
        ...row,
        activeNavigationIndex: active,
        isCollapsed: this.collapsedIndices.has(navigationIndex),
      });
      header.element.setAttribute(
        "aria-expanded",
        String(!this.collapsedIndices.has(navigationIndex)),
      );
      return header;
    }
    const view = new ReferenceRowView({
      reference,
      filePath,
      navigationIndex,
      isSelected: active === navigationIndex,
      bufferCache: this.bufferCache,
    });
    return {
      element: view.element,
      destroy: () => etch.destroySync(view),
      refreshPreview: () =>
        view.update({
          ...view.props,
          bufferCache: this.bufferCache,
          isSelected: this.activeNavigationIndex === navigationIndex,
        }),
    };
  }

  // Navigation IDs include collapsed references. Only the visible projection
  // has geometry, and it can be traversed independently of the mounted DOM.
  projectRows() {
    this.projectionDirty = false;
    this.previewsDirty = false;
    this.indexToReferenceMap.clear();
    const rows = [];
    for (const [filePath, group] of this.groupedReferences) {
      const header = this.headers.get(filePath);
      let index = header + 1;
      rows.push({ navigationIndex: header, filePath, count: group.length });
      if (this.collapsedIndices.has(header)) {
        if (
          this.activeNavigationIndex >= index &&
          this.activeNavigationIndex < index + group.length
        )
          this.setNavigationIndex(header);
        continue;
      }
      for (const reference of group) {
        this.indexToReferenceMap.set(index, reference);
        rows.push({ navigationIndex: index++, reference, filePath });
      }
    }
    this.lastNavigationIndex = rows.at(-1)?.navigationIndex ?? -1;
    this.viewport.setItems(rows);
  }

  writeAfterUpdate() {
    if (this.destroyed) return;
    if (this.projectionDirty) return this.projectRows();
    if (this.previewsDirty) {
      this.previewsDirty = false;
      for (const entry of this.viewport.mounted.values()) entry.refreshPreview?.();
    }
  }

  moveBy(delta) {
    const current = this.viewport.positions.get(this.activeNavigationIndex) ?? -1;
    const next = this.viewport.items[current + delta];
    if (next) this.moveTo(next.navigationIndex);
  }

  setNavigationIndex(index) {
    // A delayed open must not take focus back after the user moves on.
    if (index !== this.activeNavigationIndex) {
      this.referenceOpen?.abort();
      this.activeElement?.closest("li")?.classList.remove("selected");
    }
    this.activeNavigationIndex = index;
    this.activeElement?.closest("li")?.classList.add("selected");
  }

  moveTo(index) {
    if (index < 0 || !this.viewport.items.length) return;
    this.scrollNavigation?.interrupt();
    const position = this.viewport.positions.get(index) ?? this.viewport.items.length - 1;
    this.setNavigationIndex(this.viewport.items[position].navigationIndex);
    this.viewport.reveal(position);
  }

  collapseActive(isCollapsed) {
    if (
      !this.viewport.positions.has(this.activeNavigationIndex) ||
      this.indexToReferenceMap.has(this.activeNavigationIndex)
    )
      return;
    this.setGroupCollapsed(this.activeNavigationIndex, isCollapsed);
  }

  setGroupCollapsed(navigationIndex, isCollapsed) {
    this.scrollNavigation?.interrupt();
    if (this.collapsedIndices.has(navigationIndex) === isCollapsed) return Promise.resolve();
    this.projectionDirty = true;
    if (isCollapsed) {
      this.collapsedIndices.add(navigationIndex);
    } else {
      this.collapsedIndices.delete(navigationIndex);
    }
    return etch.update(this);
  }

  confirmActive() {
    const index = this.activeNavigationIndex;
    const row = this.viewport.items[this.viewport.positions.get(index)];
    if (!row) return;
    return row.reference
      ? this.openReference(row.filePath, row.reference.range.toString())
      : this.toggleGroup(index);
  }

  toggleGroup(navigationIndex) {
    if (
      this.destroyed ||
      !this.viewport.positions.has(navigationIndex) ||
      this.indexToReferenceMap.has(navigationIndex)
    )
      return;
    lumine.scrollbars.reveal(this.refs.results);
    return this.setGroupCollapsed(navigationIndex, !this.collapsedIndices.has(navigationIndex));
  }

  // Copy the buffer line of the focused reference.
  async copyActiveLine() {
    const reference = this.indexToReferenceMap.get(this.activeNavigationIndex);
    if (!reference) return;
    const buffer = this.bufferCache.get(reference.path ?? this.activeElement?.dataset.filePath);
    if (!buffer) return;
    if (!Number.isFinite(buffer.lineLengthForRow(reference.range.start.row))) return;
    const source = buffer.getTextSnapshotInRange(buffer.rangeForRow(reference.range.start.row));
    if (!source.length) return;
    if (!source.canMaterialize()) {
      lumine.notifications.addError("Unable to copy the reference line", {
        detail:
          "This line exceeds the clipboard's JavaScript string limit. Copy a smaller range or save the source to a file.",
        persistent: true,
      });
      return;
    }
    try {
      await lumine.clipboard.write(source.toString());
    } catch (error) {
      lumine.notifications.addError("Unable to copy the reference line", {
        detail: error.message,
        persistent: true,
      });
    }
  }

  handleClick(event) {
    if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
    const target = event.target?.closest?.("[data-navigation-index]");
    if (this.destroyed || !target || !this.refs.results.contains(target)) return;
    const navigationIndex = Number(target.dataset.navigationIndex);
    if (!Number.isInteger(navigationIndex) || this.elementAtIndex(navigationIndex) !== target)
      return;
    this.setNavigationIndex(navigationIndex);
    if (target.matches(".path-row")) {
      this.toggleGroup(navigationIndex);
    } else {
      this.openReference(target.dataset.filePath, target.dataset.range);
    }
    event.preventDefault();
  }

  // Bring the user to a reference, reusing an existing editor in this window.
  async openReference(filePath, rangeSpec) {
    const reference = this.indexToReferenceMap.get(this.activeNavigationIndex);
    if (
      this.destroyed ||
      !reference ||
      reference.path !== filePath ||
      reference.range.toString() !== rangeSpec
    )
      return;
    const { range } = reference;
    const workspace = lumine.workspace;
    const pane = workspace.paneForItem(this);
    const container = pane?.getContainer();
    const window = container?.getWindow();
    if (!window || pane.isDestroyed() || window.isDestroyed()) return;
    const center = window.getEditorContainer();
    const anchor = container === center ? pane : center.getActivePane();
    if (!anchor || anchor.isDestroyed()) return;

    const split = getOppositeSplit(this.splitDirection);
    const revision = this.revision;
    const controller = new AbortController();
    const { signal } = controller;
    const previous = this.referenceOpen;
    this.referenceOpen = controller;
    const current = () =>
      this.referenceOpen === controller &&
      !signal.aborted &&
      !this.destroyed &&
      this.revision === revision &&
      !pane.isDestroyed() &&
      !window.isDestroyed() &&
      !anchor.isDestroyed() &&
      pane.getContainer()?.getWindow() === window &&
      anchor.getContainer()?.getWindow() === window &&
      workspace.paneForItem(this) === pane;
    const abort = () => controller.abort();
    const activation = workspace.capturePaneActivation(pane);
    const subscriptions = new CompositeDisposable(
      activation,
      pane.onDidRemoveItem(({ item }) => {
        if (item === this) abort();
      }),
      pane.onDidChangeWindow(abort),
      pane.onWillDestroy(abort),
      window.onWillDestroy(abort),
    );
    if (anchor !== pane) {
      subscriptions.add(anchor.onDidChangeWindow(abort), anchor.onWillDestroy(abort));
    }
    const finish = () => {
      if (this.referenceOpen === controller) this.referenceOpen = null;
      signal.removeEventListener("abort", finish);
      subscriptions.dispose();
    };
    signal.addEventListener("abort", finish, { once: true });

    try {
      previous?.abort();
      if (!current()) return;
      this.scrollNavigation?.interrupt();
      lumine.scrollbars.reveal(this.refs.results);
      if (!current()) return;
      const editor = await workspace.open(filePath, {
        pane: anchor,
        searchAllPanes: "window",
        split,
        reuseSplitSibling: true,
        opener: "text-editor",
        pending: true,
        activation,
        signal,
      });
      if (!workspace.isTextEditor(editor)) return;
      const canReveal = () =>
        current() &&
        !editor.isDestroyed() &&
        workspace.paneForItem(editor)?.getContainer()?.getWindow() === window;
      if (!canReveal()) return;
      editor.unfoldBufferRow(range.start.row);
      if (!canReveal()) return;
      editor.getLastSelection().setBufferRange(range, { flash: true, autoscroll: false });
      if (canReveal()) editor.scrollToZone();
    } catch (error) {
      if (current()) {
        lumine.notifications.addError("Unable to open the reference", {
          detail: error.message,
          persistent: true,
        });
      }
    } finally {
      finish();
    }
  }

  togglePinned() {
    this.overridable = !this.overridable;
    etch.update(this);
  }

  render() {
    const referenceCount = this.referenceCount;

    return dom(
      "div",
      {
        className: `find-references-pane pane-item tab-content-separated${referenceCount === 0 ? " no-results" : ""}`,
        tabIndex: -1,
        attributes: { "data-scrollbar-kind": "panel" },
      },
      dom(
        "div",
        { className: "preview-header" },
        dom(
          "span",
          { className: "preview-count inline-block" },
          pluralize(referenceCount, "result"),
          " found in",
          " ",
          pluralize(this.groupedReferences.size, "file"),
          " for",
          " ",
          dom("span", { className: "highlight-info" }, this.symbolName ?? ""),
        ),
        dom(
          "div",
          {
            className: `btn icon ${lumine.icons.classNameFor("pin")}${this.overridable ? "" : " selected"}`,
            on: { click: () => this.togglePinned() },
          },
          "Keep results",
        ),
      ),
      dom(
        "div",
        {
          ref: "results",
          className: "results-view focusable-panel",
          tabIndex: -1,
          style: this.previewStyle,
        },
        dom("ol", { className: "list-tree has-collapsable-children", ref: "rows" }),
      ),
    );
  }
};
