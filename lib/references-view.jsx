/** @jsx etch.dom */
const {
  AnimationFrame,
  CompositeDisposable,
  Emitter,
  SourceRequest,
  TextBuffer,
} = require("lumine");
const etch = require("@lumine-code/etch");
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
    return (
      <li
        className={`list-item match-row${isSelected ? " selected" : ""}`}
        dataset={{
          navigationIndex: String(navigationIndex),
          filePath,
          range: range.toString(),
        }}
      >
        <span className="line-number">{String(range.start.row + 1)}</span>
        <span className="preview">
          {before}
          <span className="match highlight-info">{middle}</span>
          {after}
        </span>
      </li>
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
    const {
      filePath,
      references,
      navigationIndex,
      activeNavigationIndex,
      isCollapsed,
      bufferCache,
      indexToReferenceMap,
    } = this.props;
    for (let i = 0; i < references.length; i++) {
      indexToReferenceMap.set(navigationIndex + i + 1, references[i]);
    }
    const selected = navigationIndex === activeNavigationIndex ? " selected" : "";
    const collapsed = isCollapsed ? " collapsed" : "";
    return (
      <li className={`list-nested-item${selected}${collapsed}`}>
        <div
          className="list-item path-row"
          dataset={{ navigationIndex: String(navigationIndex), filePath }}
        >
          <span className="reference-group-icon" />
          <span className="path-name bright">{displayPath(filePath)}</span>
          <span className="path-match-number">
            ({pluralize(references.length, "match", "matches")})
          </span>
        </div>
        <ul className="list-tree">
          {references.map((reference, i) => (
            <ReferenceRowView
              reference={reference}
              filePath={filePath}
              navigationIndex={navigationIndex + i + 1}
              isSelected={navigationIndex + i + 1 === activeNavigationIndex}
              bufferCache={bufferCache}
            />
          ))}
        </ul>
      </li>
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
    this.element.addEventListener("focus", () => this.focus());
    if (this.pendingScrollTop !== undefined) {
      this.initialScrollFrame = new AnimationFrame();
      this.subscriptions.add(this.initialScrollFrame);
      this.didAttachToWindow();
    }

    this.trackMarker(context.marker);
    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.scrollNavigation = lumine.scrollbars.bindNavigation(this.refs.results, {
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
          "core:move-to-top": () => this.moveTo(0),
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
    for (const reference of this.references) {
      const { path } = reference;
      if (!path) continue;
      if (!projectPaths.some((projectPath) => descendsFrom(path, projectPath))) continue;
      if (this.isPathIgnored(path)) continue;
      paths.add(path);
      let group = groups.get(path);
      if (!group) groups.set(path, (group = []));
      group.push(reference);
    }
    this.groupedReferences = groups;
    this.paths = paths;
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
    for (const path of this.paths) {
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
    etch.update(this);
  }

  replaceBufferCache() {
    const previous = this.cacheOwner;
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

  async completeBufferCache() {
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
    if (this.isCurrentCache(owner)) await etch.update(this);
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
      await this.update(result);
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

  // Move keyboard focus by `delta` visible results.
  moveBy(delta) {
    let index = this.activeNavigationIndex;
    for (;;) {
      index += delta;
      if (index < 0 || index > this.lastNavigationIndex) return;
      const element = this.elementAtIndex(index);
      // Rows of a collapsed group take no space and are skipped.
      if (element && element.clientHeight > 0) break;
    }
    this.moveTo(index);
  }

  moveTo(index) {
    if (index < 0 || this.lastNavigationIndex < 0) return;
    this.scrollNavigation?.interrupt();
    this.activeNavigationIndex = Math.min(index, this.lastNavigationIndex);
    etch.update(this).then(() => {
      this.activeElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  collapseActive(isCollapsed) {
    const element = this.activeElement;
    if (!element?.matches(".path-row")) return;
    this.setGroupCollapsed(this.activeNavigationIndex, isCollapsed);
  }

  setGroupCollapsed(navigationIndex, isCollapsed) {
    this.scrollNavigation?.interrupt();
    if (isCollapsed) {
      this.collapsedIndices.add(navigationIndex);
    } else {
      this.collapsedIndices.delete(navigationIndex);
    }
    return etch.update(this);
  }

  confirmActive() {
    const element = this.activeElement;
    if (!element) return;
    if (element.matches(".path-row")) {
      return this.toggleGroup(this.activeNavigationIndex);
    }
    return this.openReference(element.dataset.filePath, element.dataset.range);
  }

  toggleGroup(navigationIndex) {
    const element = this.elementAtIndex(navigationIndex);
    if (this.destroyed || !element?.matches(".path-row") || !this.refs.results.contains(element))
      return;
    lumine.scrollbars.reveal(this.refs.results);
    return this.setGroupCollapsed(navigationIndex, !this.collapsedIndices.has(navigationIndex));
  }

  // Copy the buffer line of the focused reference.
  async copyActiveLine() {
    const reference = this.indexToReferenceMap.get(this.activeNavigationIndex);
    if (!reference) return;
    const element = this.activeElement;
    if (!element || element.matches(".path-row")) return;
    const buffer = this.bufferCache.get(element.dataset.filePath);
    if (!buffer) return;
    if (!Number.isFinite(buffer.lineLengthForRow(reference.range.start.row))) return;
    const source = buffer.getTextSnapshotInRange(buffer.rangeForRow(reference.range.start.row));
    if (!source.length) return;
    if (!source.canMaterialize()) {
      lumine.notifications.addError("Unable to copy the reference line", {
        detail:
          "This line exceeds the clipboard's JavaScript string limit. Copy a smaller range or save the source to a file.",
        dismissable: true,
      });
      return;
    }
    try {
      await lumine.clipboard.write(source.toString());
    } catch (error) {
      lumine.notifications.addError("Unable to copy the reference line", {
        detail: error.message,
        dismissable: true,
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
    if (target.matches(".path-row")) {
      this.toggleGroup(navigationIndex);
    } else {
      this.openReference(target.dataset.filePath, target.dataset.range);
    }
    this.activeNavigationIndex = navigationIndex;
    etch.update(this);
    event.preventDefault();
  }

  // Bring the user to a reference, reusing an existing editor in this window.
  async openReference(filePath, rangeSpec) {
    const references = this.groupedReferences.get(filePath);
    if (this.destroyed || !references?.length) return;
    const reference = references.find((ref) => ref.range.toString() === rangeSpec) ?? references[0];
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
          dismissable: true,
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
    let navigationIndex = 0;
    const groups = [];
    for (const [filePath, references] of this.groupedReferences) {
      groups.push(
        <ReferenceGroupView
          filePath={filePath}
          references={references}
          navigationIndex={navigationIndex}
          activeNavigationIndex={this.activeNavigationIndex}
          isCollapsed={this.collapsedIndices.has(navigationIndex)}
          bufferCache={this.bufferCache}
          indexToReferenceMap={this.indexToReferenceMap}
        />,
      );
      navigationIndex += references.length + 1;
    }
    this.lastNavigationIndex = navigationIndex - 1;

    let referenceCount = 0;
    for (const references of this.groupedReferences.values()) {
      referenceCount += references.length;
    }

    return (
      <div
        className={`find-references-pane pane-item tab-content-separated${referenceCount === 0 ? " no-results" : ""}`}
        tabIndex={-1}
        attributes={{ "data-scrollbar-kind": "panel" }}
      >
        <div className="preview-header">
          <span className="preview-count inline-block">
            {pluralize(referenceCount, "result")} found in{" "}
            {pluralize(this.groupedReferences.size, "file")} for{" "}
            <span className="highlight-info">{this.symbolName ?? ""}</span>
          </span>
          <div
            className={`btn icon icon-pin${this.overridable ? "" : " selected"}`}
            on={{ click: () => this.togglePinned() }}
          >
            Keep results
          </div>
        </div>
        <div
          ref="results"
          className="results-view focusable-panel"
          tabIndex={-1}
          style={this.previewStyle}
        >
          <ol className="list-tree has-collapsable-children">{groups}</ol>
        </div>
      </div>
    );
  }
};
