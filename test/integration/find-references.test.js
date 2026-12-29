const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Disposable, Icon } = require("lumine");
const etch = require("@lumine-code/etch");
const removeTemporaryDirectory = require("../helpers/temporary-directory");
let ReferencesView;

const packageRoot = path.join(__dirname, "../..");

// Flushes pending microtasks so async provider/render chains settle without
// advancing the fake clock.
async function microtasks(count = 40) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

describe("find-references", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, editor, disposables, delay, tempDir, alphaPath, betaPath;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    disposables = new CompositeDisposable();
    lumine.notifications.clear();

    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "find-references-")));
    alphaPath = path.join(tempDir, "alpha.js");
    betaPath = path.join(tempDir, "beta.js");
    fs.writeFileSync(alphaPath, "hello world\nplain line\nhello again\n");
    fs.writeFileSync(betaPath, "// beta\nuse hello here\n");
    lumine.project.setPaths([tempDir]);

    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    ReferencesView = require("../../lib/references-view");
    delay = lumine.config.get("find-references.delay");

    editor = await lumine.workspace.open(alphaPath);
    await microtasks();
  });

  afterEach(async (t) => {
    try {
      disposables.dispose();
      await lumine.packages.deactivatePackage("find-references");
    } finally {
      t.mock.timers.reset();
    }
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
    lumine.project.setPaths([]);
    await removeTemporaryDirectory(tempDir);
  });

  it("registers file commands only on non-mini editors", () => {
    const commands = lumine.commands.findCommands({ target: lumine.views.getView(editor) });
    assert.equal(
      commands.some(({ name }) => name === "find-references:highlight"),
      true,
    );
  });

  // A provider following the `find-references` service contract (see
  // ide's references provider): `grammarScopes` is a getter,
  // `isEditorSupported` is a cheap sync check, and `findReferences` resolves
  // to `{ symbolName, references }` with range-compatible arrays, or `null`.
  function addProvider(findReferences) {
    const provider = {
      name: "Reference Stub",
      packageName: "find-references-spec",
      get grammarScopes() {
        return [editor.getGrammar().scopeName];
      },
      isEditorSupported: () => true,
      findReferences,
    };
    disposables.add(mainModule.consumeFindReferences(provider));
    return provider;
  }

  function makeResult() {
    return {
      symbolName: "hello",
      references: [
        {
          path: alphaPath,
          range: [
            [0, 0],
            [0, 5],
          ],
        },
        {
          path: alphaPath,
          range: [
            [2, 0],
            [2, 5],
          ],
        },
        {
          path: betaPath,
          range: [
            [1, 4],
            [1, 9],
          ],
          name: "hello",
        },
      ],
    };
  }

  it("does not invoke providers or allocate reference markers for None", async (t) => {
    const findReferences = t.mock.fn(globalThis.mockResult.value(makeResult()));
    addProvider(findReferences);
    editor.setGrammar(lumine.grammars.nullGrammar);
    const allocate = t.mock.method(editor, "addMarkerLayer");
    assert.equal(
      lumine.commands.canDispatch(editor.getElement(), "find-references:show-panel"),
      false,
    );
    assert.equal(await mainModule.manager.findReferencesAtPosition(editor, [0, 1]), null);
    mainModule.manager.highlightReferences(editor, makeResult().references, true);
    assert.equal(findReferences.mock.callCount(), 0);
    assert.equal(allocate.mock.callCount(), 0);
  });

  it("keeps empty and cleared highlight layers out of subsequent keystrokes", async (t) => {
    const manager = mainModule.manager;
    manager.highlightReferences(editor, [], true);
    assert.equal(manager.markerLayersForEditors.has(editor), false);
    addProvider(async () => makeResult());
    await manager.requestReferencesUnderCursor(true);
    const layer = manager.markerLayersForEditors.get(editor);
    assert.ok(layer.getMarkerCount() > 0);
    editor.getBuffer().insert([1, 0], "first");
    assert.equal(manager.getMarkersForEditor(editor).length, 0);
    // The editor can inspect its layers independently when applying a
    // buffer edit. Measure only the package's own invalidation work.
    const clear = t.mock.method(manager, "clearHighlight");
    editor.getBuffer().insert([1, 0], "second");
    assert.equal(clear.mock.callCount(), 0);
  });

  it("clears a retained None source and avoids previews of other None files", async () => {
    const grammar = editor.getGrammar();
    addProvider(() => makeResult());
    const other = await lumine.workspace.open(betaPath);
    other.setGrammar(lumine.grammars.nullGrammar);
    await mainModule.manager.requestReferencesForPanel({ target: editor.getElement() });
    const view = lumine.workspace.getPaneItems().find((item) => item instanceof ReferencesView);
    assert.equal(view.bufferCache.get(betaPath), null);
    assert.equal(view.references.length, 3);
    editor.setGrammar(lumine.grammars.nullGrammar);
    await microtasks();
    assert.deepEqual(view.references, []);
    editor.setGrammar(grammar);
    await microtasks();
    assert.equal(view.references.length, 3);
  });

  describe("automatic highlighting", () => {
    function startHighlightClock(t) {
      // Opening the fixture scheduled an initial lookup on the real clock.
      // Only the subsequent cursor movements belong to the test clock.
      clearTimeout(mainModule.manager.cursorMoveTimer);
      t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
      return (ms) => t.mock.timers.tick(ms);
    }

    it("highlights references after the cursor rests and reports them via find-references.markers", async (t) => {
      const tick = startHighlightClock(t);
      const findReferences = t.mock.fn(async () => makeResult());
      addProvider(findReferences);
      const marks = mainModule.provideFindReferencesMarkers();
      const changed = t.mock.fn();
      disposables.add(marks.onDidChangeMarkers(changed));

      editor.setCursorBufferPosition([0, 2]);
      await microtasks();
      assert.equal(findReferences.mock.callCount(), 0);

      tick(delay - 1);
      await microtasks();
      assert.equal(findReferences.mock.callCount(), 0);
      assert.deepEqual(marks.getMarkersForEditor(editor), []);

      tick(1);
      await microtasks();
      assert.ok(findReferences.mock.callCount() > 0);
      const [calledEditor, point] = findReferences.mock.calls.at(-1).arguments;
      assert.equal(calledEditor, editor);
      assert.equal(point.isEqual([0, 2]), true);

      // The reference under the cursor is skipped by default, so only the
      // other in-file reference gets an occurrence marker; both service
      // surfaces report the change.
      const markers = marks.getMarkersForEditor(editor);
      assert.equal(markers.length, 1);
      assert.equal(
        markers[0].getBufferRange().isEqual([
          [2, 0],
          [2, 5],
        ]),
        true,
      );
      assert.ok(changed.mock.callCount() > 0);

      // The markers carry a highlight layer decoration with the rebranded
      // class.
      const decoration = mainModule.manager.layerDecorationsForEditors.get(editor);
      assert.equal(decoration.getProperties().type, "highlight");
      assert.equal(decoration.getProperties().class, "find-references-reference");

      // Existing markers remain until the next lookup replaces them.
      changed.mock.resetCalls();
      editor.setCursorBufferPosition([1, 0]);
      assert.deepEqual(marks.getMarkersForEditor(editor), markers);
      assert.equal(changed.mock.callCount(), 0);

      tick(delay);
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor).length, 2);
    });

    function addDeferredProvider(t) {
      const tick = startHighlightClock(t);
      const requests = [];
      const findReferences = t.mock.fn(() => new Promise((resolve) => requests.push(resolve)));
      addProvider(findReferences);
      return { requests, findReferences, tick };
    }

    function startHighlightRequest(t) {
      const { requests, tick } = addDeferredProvider(t);
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      assert.equal(requests.length, 1);
      return { requests, marks, tick };
    }

    it("keeps the same markers while moving within a symbol and awaiting the next result", async (t) => {
      const { requests, findReferences, tick } = addDeferredProvider(t);
      const marks = mainModule.provideFindReferencesMarkers();
      const changed = t.mock.fn();
      disposables.add(marks.onDidChangeMarkers(changed));

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);
      assert.equal(markers.length, 1);
      changed.mock.resetCalls();

      lumine.commands.dispatch(lumine.views.getView(editor), "core:move-right");
      assert.equal(editor.getCursorBufferPosition().isEqual([0, 3]), true);
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
      assert.equal(changed.mock.callCount(), 0);

      tick(delay - 1);
      assert.equal(findReferences.mock.callCount(), 1);
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);

      tick(1);
      assert.equal(findReferences.mock.callCount(), 2);
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
      assert.equal(changed.mock.callCount(), 0);

      requests[1](makeResult());
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
      assert.equal(changed.mock.callCount(), 0);
    });

    it("ignores an old result while the next cursor position is still debouncing", async (t) => {
      const { requests, marks, tick } = startHighlightRequest(t);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);

      editor.setCursorBufferPosition([1, 0]);
      tick(delay);
      editor.setCursorBufferPosition([1, 1]);
      requests[1](null);
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);

      tick(delay);
      requests[2]({
        references: [
          {
            path: alphaPath,
            range: [
              [1, 6],
              [1, 10],
            ],
          },
        ],
      });
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor).length, 1);
      assert.equal(
        marks
          .getMarkersForEditor(editor)[0]
          .getBufferRange()
          .isEqual([
            [1, 6],
            [1, 10],
          ]),
        true,
      );
    });

    it("does not replace a newer result with an older response", async (t) => {
      const { requests, marks, tick } = startHighlightRequest(t);
      editor.setCursorBufferPosition([1, 0]);
      tick(delay);
      requests[1]({
        references: [
          {
            path: alphaPath,
            range: [
              [1, 6],
              [1, 10],
            ],
          },
        ],
      });
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);
      assert.equal(markers.length, 1);

      requests[0](makeResult());
      await microtasks();
      assert.deepEqual(marks.getMarkersForEditor(editor), markers);
      assert.equal(
        markers[0].getBufferRange().isEqual([
          [1, 6],
          [1, 10],
        ]),
        true,
      );
    });

    for (const [name, result] of [
      ["null", null],
      ["empty", { references: [] }],
    ]) {
      it(`clears prior highlights in every editor when the latest result is ${name}`, async (t) => {
        const betaEditor = await lumine.workspace.open(betaPath, { split: "right" });
        lumine.workspace.paneForItem(editor).activate();
        const { requests, tick } = addDeferredProvider(t);
        const marks = mainModule.provideFindReferencesMarkers();

        editor.setCursorBufferPosition([0, 2]);
        tick(delay);
        requests[0](makeResult());
        await microtasks();
        assert.equal(marks.getMarkersForEditor(editor).length, 1);
        assert.equal(marks.getMarkersForEditor(betaEditor).length, 1);

        editor.setCursorBufferPosition([1, 0]);
        assert.equal(marks.getMarkersForEditor(editor).length, 1);
        assert.equal(marks.getMarkersForEditor(betaEditor).length, 1);
        tick(delay);
        requests[1](result);
        await microtasks();
        assert.deepEqual(marks.getMarkersForEditor(editor), []);
        assert.deepEqual(marks.getMarkersForEditor(betaEditor), []);
        assert.equal(lumine.notifications.getNotifications().length, 0);
      });
    }

    for (const [reason, invalidate] of [
      ["an edit", () => editor.getBuffer().insert([1, 0], "changed ")],
      ["a second cursor", () => editor.addCursorAtBufferPosition([1, 0])],
      [
        "disabling automatic highlights",
        () => lumine.config.set("find-references.autoHighlight", false),
      ],
      ["losing the active text editor", () => mainModule.manager.updateCurrentEditor(null)],
    ]) {
      it("clears highlights and ignores a pending result after " + reason, async (t) => {
        const { requests, marks, tick } = startHighlightRequest(t);
        requests[0](makeResult());
        await microtasks();
        assert.equal(marks.getMarkersForEditor(editor).length, 1);
        editor.setCursorBufferPosition([0, 3]);
        tick(delay);
        invalidate();
        assert.deepEqual(marks.getMarkersForEditor(editor), []);
        requests[1](makeResult());
        await microtasks();
        assert.deepEqual(marks.getMarkersForEditor(editor), []);
        // Let the edit's stop-changing notification settle on its own clock.
        tick(editor.getBuffer().stoppedChangingDelay);
      });
    }

    it("ignores a result from the previously active editor", async (t) => {
      const { requests, marks } = startHighlightRequest(t);
      t.mock.timers.reset();
      const betaEditor = await lumine.workspace.open(betaPath);
      requests[0](makeResult());
      await microtasks();
      assert.deepEqual(marks.getMarkersForEditor(betaEditor), []);
      assert.deepEqual(marks.getMarkersForEditor(editor), []);
    });

    it("ignores a result after the package has deactivated", async (t) => {
      const { requests, tick } = addDeferredProvider(t);
      const manager = mainModule.manager;

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      await lumine.packages.deactivatePackage("find-references");
      requests[0](makeResult());
      await microtasks();
      assert.deepEqual(manager.getMarkersForEditor(editor), []);
      assert.equal(manager.markerLayersForEditors.size, 0);
    });

    it("keeps highlights when a panel request supersedes a pending highlight request", async (t) => {
      const { requests, findReferences, tick } = addDeferredProvider(t);
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);

      editor.setCursorBufferPosition([0, 3]);
      tick(delay);
      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:show-panel");
      const highlight = findReferences.mock.calls[1].arguments[2];
      const panel = findReferences.mock.calls[2].arguments[2];
      assert.equal(highlight.intent, "highlight");
      assert.equal(highlight.signal.aborted, true);
      assert.equal(panel.intent, "panel");
      assert.equal(panel.signal.aborted, false);
      requests[1](null);
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
      requests[2](null);
      await microtasks();
      tick(delay);
      assert.equal(findReferences.mock.callCount(), 3);
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);

      editor.setCursorBufferPosition([0, 4]);
      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:show-panel");
      requests[3](null);
      await microtasks();
      tick(delay);
      assert.equal(findReferences.mock.callCount(), 4);
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
    });

    it("keeps highlights when a panel refresh supersedes a pending highlight request", async (t) => {
      const { requests, findReferences, tick } = addDeferredProvider(t);
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);

      editor.setCursorBufferPosition([0, 3]);
      tick(delay);
      const refresh = mainModule.manager.findReferencesAtPosition(
        editor,
        editor.getCursorBufferPosition(),
      );
      requests[1](null);
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
      requests[2](null);
      await refresh;

      editor.setCursorBufferPosition([0, 4]);
      const nextRefresh = mainModule.manager.findReferencesAtPosition(
        editor,
        editor.getCursorBufferPosition(),
      );
      requests[3](null);
      await nextRefresh;
      tick(delay);
      assert.equal(findReferences.mock.callCount(), 5);
      requests[4](makeResult());
      await microtasks();
      assert.equal(marks.getMarkersForEditor(editor)[0], markers[0]);
    });

    it("highlights on command even when autoHighlight is disabled", async (t) => {
      const tick = startHighlightClock(t);
      lumine.config.set("find-references.autoHighlight", false);
      addProvider(async () => makeResult());
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([1, 2]);
      tick(delay + 1);
      await microtasks();
      assert.deepEqual(marks.getMarkersForEditor(editor), []);

      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:highlight");
      await microtasks();
      // The cursor sits inside no reference, so both in-file references get
      // markers.
      assert.equal(marks.getMarkersForEditor(editor).length, 2);
    });

    it("does nothing when the provider resolves null", async (t) => {
      const tick = startHighlightClock(t);
      const findReferences = t.mock.fn(() => Promise.resolve(null));
      addProvider(findReferences);
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      await microtasks();
      assert.ok(findReferences.mock.callCount() > 0);
      assert.deepEqual(marks.getMarkersForEditor(editor), []);
      assert.equal(lumine.notifications.getNotifications().length, 0);
    });

    it("shows one persistent error notification when the provider rejects", async (t) => {
      const tick = startHighlightClock(t);
      addProvider(async () => {
        throw new Error("no can do");
      });

      editor.setCursorBufferPosition([0, 2]);
      tick(delay);
      await microtasks();
      let notifications = lumine.notifications.getNotifications();
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].getType(), "error");
      assert.equal(notifications[0].isPersistent(), true);
      assert.equal(notifications[0].getOptions().detail, "no can do");

      // Repeated failures reuse the open notification instead of stacking.
      editor.setCursorBufferPosition([2, 2]);
      tick(delay);
      await microtasks();
      assert.equal(lumine.notifications.getNotifications().length, 1);

      // Once dismissed, the next failure may raise a fresh one.
      notifications[0].dismiss();
      editor.setCursorBufferPosition([0, 3]);
      tick(delay);
      await microtasks();
      assert.equal(lumine.notifications.getNotifications().length, 2);
    });
  });

  describe("the results panel", () => {
    beforeEach(async () => {
      addProvider(async () => makeResult());
      // Keep every referenced buffer open so the panel previews render without
      // hitting the disk.
      await lumine.workspace.open(betaPath);
      editor = await lumine.workspace.open(alphaPath);
      await microtasks();
    });

    function getPanel() {
      return lumine.workspace.getPaneItems().find((item) => item instanceof ReferencesView);
    }

    async function showPanel() {
      await lumine.commands.dispatch(lumine.views.getView(editor), "find-references:show-panel");
      return getPanel();
    }

    // Keep the real editor opening and activation path. A DOM mousedown
    // doesn't return the handler's promise, so capture the actual request.
    async function delayedOpen(t, panel, target, trigger, whilePending) {
      const workspace = lumine.workspace;
      const open = workspace.open.bind(workspace);
      const gate = Promise.withResolvers();
      const requests = t.mock.method(panel, "openReference");
      let signal;
      t.mock.method(workspace, "open", async (uri, ...args) => {
        if (uri === target) {
          signal = args[0].signal;
          await gate.promise;
        }
        return open(uri, ...args);
      });
      const command = trigger();
      const request = requests.mock.calls[0];
      try {
        assert.equal(requests.mock.callCount(), 1);
        assert.equal(request.arguments[0], target);
        assert.equal(signal.aborted, false);
        assert.equal(workspace.paneForItem(panel).getActiveItem(), panel);
        await whilePending?.(signal);
      } finally {
        gate.resolve();
        await command;
        await request?.result;
      }
    }

    function referenceRow(panel, filePath) {
      return Array.from(panel.element.querySelectorAll(".match-row")).find(
        (candidate) => candidate.dataset.filePath === filePath,
      );
    }

    const click = (element) =>
      element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

    function delayedClick(t, panel, filePath, whilePending) {
      return delayedOpen(
        t,
        panel,
        filePath,
        () => click(referenceRow(panel, filePath)),
        whilePending,
      );
    }

    function selectReference(panel, filePath) {
      panel.activeNavigationIndex = Number(referenceRow(panel, filePath).dataset.navigationIndex);
    }

    it("navigates large reference groups and releases collapsed rows", async () => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      const sample = panel.references[0];
      panel.refs.results.style.cssText = "height:180px;flex:none;overflow:auto";
      await panel.update({ references: Array.from({ length: 5000 }, () => ({ ...sample })) });
      assert.ok(panel.element.querySelectorAll(".match-row").length < 80);
      panel.moveTo(5000);
      assert.equal(panel.activeElement.dataset.navigationIndex, "5000");
      await panel.setGroupCollapsed(0, true);
      assert.equal(panel.element.querySelectorAll(".match-row").length, 0);
      assert.equal(panel.activeNavigationIndex, 0);
      await panel.setGroupCollapsed(0, false);
      panel.moveBy(1);
      assert.equal(panel.activeElement.matches(".match-row"), true);
    });

    it("filters once per distinct file and keeps mounted rows on pinning", async (t) => {
      const panel = await showPanel();
      const sample = panel.references[0];
      const filter = t.mock.method(panel, "isPathIgnored");
      await panel.update({ references: Array.from({ length: 5000 }, () => ({ ...sample })) });
      assert.equal(filter.mock.callCount(), 1);
      panel.moveTo(5000);
      const before = panel.activeElement;
      const project = t.mock.method(panel, "projectRows");
      panel.togglePinned();
      await etch.update(panel);
      assert.equal(panel.overridable, false);
      assert.equal(panel.activeElement, before);
      assert.equal(project.mock.callCount(), 0);
    });

    it("moves the only selection from a remounted file header to a reference", async () => {
      const panel = await showPanel();
      panel.moveTo(0);
      await panel.setGroupCollapsed(0, true);
      await panel.setGroupCollapsed(0, false);
      panel.moveBy(1);
      const selected = panel.refs.results.querySelectorAll(".selected");
      assert.equal(selected.length, 1);
      assert.equal(selected[0], panel.activeElement);
      panel.moveBy(-1);
      assert.ok(panel.activeElement.parentElement.matches(".list-nested-item.selected"));
    });

    it("keeps file folds and the selected match when a live refresh repeats the result", async () => {
      const panel = await showPanel();
      const header = panel.headers.get(alphaPath);
      await panel.setGroupCollapsed(header, true);
      panel.moveTo(panel.headers.get(betaPath) + 1);
      const before = panel.activeElement;
      assert.ok(before.matches(".match-row"));
      await panel.refresh();
      assert.equal(panel.collapsedIndices.has(header), true);
      assert.equal(panel.activeElement, before);
      assert.equal(panel.activeElement.dataset.filePath, betaPath);
      assert.equal(panel.refs.results.querySelectorAll(".selected").length, 1);
    });

    it("refreshes surrounding text without replacing an unchanged match", async () => {
      const panel = await showPanel();
      const before = referenceRow(panel, alphaPath);
      editor.getBuffer().insert([0, 5], " new");
      await panel.refresh();
      await globalThis.waitForFrames(
        () => before.querySelector(".preview").textContent === "hello new world",
      );
      assert.equal(referenceRow(panel, alphaPath), before);
      assert.equal(before.querySelector(".match").textContent, "hello");
    });

    it("ignores an obsolete click between replacing results and painting them", async (t) => {
      const panel = await showPanel();
      const previous = referenceRow(panel, alphaPath);
      const open = t.mock.method(lumine.workspace, "open", async () => null);
      const update = panel.update({ references: panel.references.slice(1) });
      click(previous);
      await update;
      assert.equal(open.mock.callCount(), 0);
    });

    it("keeps the active reference and folds with their files across service changes", async () => {
      editor.setCursorBufferPosition([2, 2]);
      const panel = await showPanel();
      const [first, second] = [...panel.groupedReferences.keys()];
      const header = panel.headers.get(first);
      await panel.setGroupCollapsed(header, true);
      selectReference(panel, second);
      const selected = panel.indexToReferenceMap.get(panel.activeNavigationIndex);
      const lease = lumine.packages.serviceHub.provide("tree-view.sorting", "1.1.0", {
        sortProjectPaths: async (paths) => paths.toReversed(),
        onDidChange: () => new Disposable(),
      });
      disposables.add(lease);
      await microtasks();
      assert.equal(panel.viewport.items[0].filePath, second);
      assert.equal(panel.indexToReferenceMap.get(panel.activeNavigationIndex), selected);
      assert.equal(panel.viewport.items.at(-1).navigationIndex, header);
      lease.dispose();
      await microtasks();
      assert.equal(panel.viewport.items[0].filePath, first);
      assert.equal(panel.viewport.items[1].filePath, second);
      assert.equal(panel.indexToReferenceMap.get(panel.activeNavigationIndex), selected);
    });

    it("renders grouped results and opens a reference on click", async (t) => {
      editor.setCursorBufferPosition([2, 2]);
      const panel = await showPanel();
      assert.notEqual(panel, undefined);
      assert.ok(panel.getTitle().includes("hello"));
      assert.equal(panel.serialize, undefined);

      assert.equal(panel.element.querySelectorAll("li.list-nested-item").length, 2);
      const rows = Array.from(panel.element.querySelectorAll("li.match-row"));
      assert.equal(rows.length, 3);
      assert.ok(
        panel.element
          .querySelector(".preview-count")
          .textContent.includes("3 results found in 2 files"),
      );
      assert.ok(
        panel.element.querySelector(".reference-group-icon.icon-file-text") instanceof HTMLElement,
      );
      disposables.add(
        lumine.icons.addProvider(
          {
            id: "find-references-spec",
            handles: ["path"],
            usesContext: true,
            iconFor(target) {
              return target.context === "find-references" ? Icon.classes(["icon-flame"]) : null;
            },
          },
          { priority: 100 },
        ),
      );
      assert.ok(
        panel.element.querySelector(".reference-group-icon.icon-flame") instanceof HTMLElement,
      );

      // Rows preview the buffer line with the matched segment highlighted.
      const alphaRow = rows.find((row) => row.dataset.filePath === alphaPath);
      assert.equal(alphaRow.querySelector(".preview").textContent, "hello world");
      assert.equal(alphaRow.querySelector(".match").textContent, "hello");

      // A click on a row jumps to the reference.
      await delayedClick(t, panel, betaPath);
      const active = lumine.workspace.getActiveTextEditor();
      assert.equal(active?.getPath(), betaPath);
      assert.equal(
        active
          .getLastSelection()
          .getBufferRange()
          .isEqual([
            [1, 4],
            [1, 9],
          ]),
        true,
      );
    });

    it("navigates with core commands and opens the selected row on confirm", async (t) => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();

      // Down twice: past the first group header onto its first row.
      lumine.commands.dispatch(panel.element, "core:move-down");
      lumine.commands.dispatch(panel.element, "core:move-down");
      await delayedOpen(t, panel, alphaPath, () =>
        lumine.commands.dispatch(panel.element, "core:confirm"),
      );

      const active = lumine.workspace.getActiveTextEditor();
      assert.equal(active?.getPath(), alphaPath);
      assert.equal(
        active
          .getLastSelection()
          .getBufferRange()
          .isEqual([
            [0, 0],
            [0, 5],
          ]),
        true,
      );
    });

    it("keeps a delayed click current when a boundary command stays on the same row", async (t) => {
      const panel = await showPanel();
      await delayedClick(t, panel, betaPath, async (signal) => {
        await lumine.commands.dispatch(panel.element, "core:move-to-bottom");
        assert.equal(panel.activeNavigationIndex, panel.lastNavigationIndex);
        assert.equal(signal.aborted, false);
      });
      const active = lumine.workspace.getActiveTextEditor();
      assert.equal(active.getPath(), betaPath);
      assert.equal(active.getSelectedText(), "hello");
    });

    for (const change of ["keyboard navigation", "a group click"]) {
      it(`keeps the results active after ${change} supersedes a delayed click`, async (t) => {
        const panel = await showPanel();
        const pane = lumine.workspace.paneForItem(panel);
        const beta = pane.itemForURI(betaPath);
        const before = beta.getSelectedBufferRange();
        await delayedClick(t, panel, betaPath, async (signal) => {
          const previous = panel.activeNavigationIndex;
          if (change === "keyboard navigation") {
            await lumine.commands.dispatch(panel.element, "core:move-up");
            await lumine.commands.dispatch(panel.element, "core:move-up");
          } else click(panel.element.querySelector(".path-row"));
          assert.notEqual(panel.activeNavigationIndex, previous);
          assert.equal(signal.aborted, true);
        });
        assert.ok(pane.getActiveItem() === panel);
        assert.ok(beta.getSelectedBufferRange().isEqual(before));
      });
    }

    it("keeps a second click selected when the earlier open finishes last", async (t) => {
      const panel = await showPanel();
      await delayedClick(t, panel, betaPath, async (signal) => {
        click(referenceRow(panel, alphaPath));
        const second = panel.openReference.mock.calls.at(-1);
        assert.equal(second.arguments[0], alphaPath);
        assert.equal(signal.aborted, true);
        await second.result;
      });
      assert.equal(lumine.workspace.getActiveTextEditor(), editor);
      assert.equal(editor.getSelectedText(), "hello");
      assert.ok(
        editor.getSelectedBufferRange().isEqual([
          [0, 0],
          [0, 5],
        ]),
      );
    });

    it("opens a reference in the detached results window and reuses its open editor", async () => {
      const workspace = lumine.workspace;
      const panel = await showPanel();
      const mainWindow = workspace.getMainWindow();
      const mainPane = workspace.paneForItem(editor);
      const original = mainPane.itemForURI(betaPath);
      const detached = await workspace.openEditorWindow({ show: false });
      const previousSplit = lumine.config.get("find-references.splitDirection");
      try {
        const destination = detached.getEditorContainer().getActivePane();
        await workspace.movePaneItem(panel, { targetPane: destination });
        mainPane.activateItem(editor);
        mainPane.activate();
        assert.equal(workspace.getActivePane().getContainer().getWindow(), mainWindow);

        selectReference(panel, betaPath);
        await lumine.commands.dispatch(panel.element, "core:confirm");
        const opened = destination.itemForURI(betaPath);
        assert.equal(workspace.isTextEditor(opened), true);
        assert.notEqual(opened, original);
        assert.equal(opened.getSelectedText(), "hello");
        assert.equal(mainPane.itemForURI(betaPath), original);

        lumine.config.set("find-references.splitDirection", "right");
        await lumine.commands.dispatch(panel.element, "core:confirm");
        assert.deepEqual(detached.getEditorContainer().getPanes(), [destination]);
        assert.equal(destination.itemForURI(betaPath), opened);
      } finally {
        lumine.config.set("find-references.splitDirection", previousSplit);
        await workspace.discardEditorWindows();
      }
    });

    it("opens an unopened reference in the existing opposite sibling", async () => {
      const workspace = lumine.workspace;
      const previousSplit = lumine.config.get("find-references.splitDirection");
      try {
        lumine.config.set("find-references.splitDirection", "right");
        const source = workspace.paneForItem(editor);
        const panel = await showPanel();
        const panelPane = workspace.paneForItem(panel);
        assert.notEqual(panelPane, source);
        assert.equal(panelPane.findLeftmostSibling(), source);

        const target = path.join(tempDir, "unopened.js");
        const { range } = panel.references.find((reference) => reference.path === betaPath);
        fs.writeFileSync(target, "first line\nuse hello here\n");
        await panel.update({ references: [{ path: target, range }] });
        selectReference(panel, target);
        const panes = source.getContainer().getPanes().slice();

        await lumine.commands.dispatch(panel.element, "core:confirm");
        assert.deepEqual(source.getContainer().getPanes(), panes);
        assert.equal(source.itemForURI(target)?.getSelectedText(), "hello");
      } finally {
        lumine.config.set("find-references.splitDirection", previousSplit);
      }
    });

    it("cancels a late reference when the user has activated another pane", async (t) => {
      const workspace = lumine.workspace;
      const panel = await showPanel();
      const origin = workspace.paneForItem(panel);
      const preview = origin.itemForURI(betaPath);
      const elsewhere = origin.splitRight({ activate: false });
      const other = workspace.buildTextEditor();
      elsewhere.activateItem(other);
      const target = path.join(tempDir, "delayed-reference.js");
      const { range } = panel.references.find((reference) => reference.path === betaPath);
      fs.writeFileSync(target, "first line\nuse hello here\n");
      await panel.update({ references: [{ path: target, range }] });
      selectReference(panel, target);
      const previousPending = lumine.config.get("core.allowPendingPaneItems");
      lumine.config.set("core.allowPendingPaneItems", true);
      origin.setPendingItem(preview);
      origin.activate();
      const opened = Promise.withResolvers();
      const release = Promise.withResolvers();
      const openTextFile = workspace.openTextFile.bind(workspace);
      t.mock.method(workspace, "openTextFile", async (uri, ...args) => {
        if (uri === target) {
          opened.resolve();
          await release.promise;
        }
        return openTextFile(uri, ...args);
      });
      let confirmation;
      try {
        confirmation = lumine.commands.dispatch(panel.element, "core:confirm");
        await opened.promise;
        elsewhere.activate();
        release.resolve();
        await confirmation;

        assert.equal(origin.itemForURI(target), undefined);
        assert.equal(origin.getPendingItem(), preview);
        assert.equal(origin.itemForURI(betaPath), preview);
        assert.equal(origin.getActiveItem(), panel);
        assert.equal(elsewhere.getActiveItem(), other);
        assert.equal(workspace.getActivePane(), elsewhere);
      } finally {
        release.resolve();
        await confirmation;
        lumine.config.set("core.allowPendingPaneItems", previousPending);
      }
    });

    for (const retirement of ["close", "move", "replace the results"]) {
      it(`cancels a held reference open when the results ${retirement}`, async (t) => {
        const workspace = lumine.workspace;
        const panel = await showPanel();
        selectReference(panel, betaPath);
        const pane = workspace.paneForItem(panel);
        let release;
        const open = t.mock.method(
          workspace,
          "open",
          () => new Promise((resolve) => (release = resolve)),
        );
        const unfold = t.mock.method(editor, "unfoldBufferRow", () => {});
        const select = t.mock.method(editor.getLastSelection(), "setBufferRange", () => {});
        const scroll = t.mock.method(editor, "scrollToZone", () => {});
        const opening = lumine.commands.dispatch(panel.element, "core:confirm");
        const { signal } = open.mock.calls.at(-1).arguments[1];
        assert.equal(signal.aborted, false);
        try {
          if (retirement === "close") await pane.destroyItem(panel, true);
          else if (retirement === "move")
            await workspace.movePaneItem(panel, { splitDirection: "right" });
          else await panel.update({ references: panel.references.slice() });
          assert.equal(signal.aborted, true);
        } finally {
          release(editor);
          await opening;
        }
        assert.equal(unfold.mock.callCount(), 0);
        assert.equal(select.mock.callCount(), 0);
        assert.equal(scroll.mock.callCount(), 0);
      });
    }

    it("does not apply an older confirmation once a new reference is requested", async (t) => {
      const panel = await showPanel();
      const pending = [];
      t.mock.method(
        lumine.workspace,
        "open",
        (filePath, { signal }) =>
          new Promise((resolve) => pending.push({ resolve, signal, filePath })),
      );
      const select = t.mock.method(editor.getLastSelection(), "setBufferRange");
      selectReference(panel, betaPath);
      const older = lumine.commands.dispatch(panel.element, "core:confirm");
      selectReference(panel, alphaPath);
      const newer = lumine.commands.dispatch(panel.element, "core:confirm");
      assert.deepEqual(
        pending.map(({ filePath }) => filePath),
        [betaPath, alphaPath],
      );
      assert.equal(pending[0].signal.aborted, true);
      assert.equal(pending[1].signal.aborted, false);

      pending[0].resolve(editor);
      await older;
      assert.equal(select.mock.callCount(), 0);
      pending[1].resolve(editor);
      await newer;
      assert.equal(select.mock.callCount(), 1);
      assert.equal(
        editor.getSelectedBufferRange().isEqual([
          [0, 0],
          [0, 5],
        ]),
        true,
      );
      assert.equal(editor.getSelectedText(), "hello");
    });

    it("reveals the results once for each handled boundary command without scrolling", async (t) => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      lumine.commands.dispatch(panel.element, "core:move-down");
      lumine.commands.dispatch(panel.element, "core:move-down");
      assert.equal(panel.activeElement.matches(".match-row"), true);
      const index = panel.activeNavigationIndex;
      const scrollTop = panel.refs.results.scrollTop;
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

      for (const command of ["core:move-left", "core:move-right"]) {
        lumine.commands.dispatch(panel.element, command);
        assert.equal(panel.activeNavigationIndex, index);
        assert.equal(panel.refs.results.scrollTop, scrollTop);
      }
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.refs.results], [panel.refs.results]]);

      reveal.mock.resetCalls();
      lumine.commands.dispatch(panel.element, "core:move-up");
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.refs.results]]);
    });

    it("does not signal navigation for rendering, copying, text or unhandled commands", async (t) => {
      const panel = await showPanel();
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
      const copy = t.mock.method(panel, "copyActiveLine", async () => {});
      await etch.update(panel);
      lumine.commands.dispatch(panel.element, "core:copy");
      panel.element.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
      lumine.commands.dispatch(panel.element, "unknown:navigation");
      assert.equal(copy.mock.callCount(), 1);
      assert.equal(reveal.mock.callCount(), 0);
    });

    for (const gesture of ["click", "confirm"]) {
      it(`reports a reference once for ${gesture} using its original target`, async (t) => {
        const panel = await showPanel();
        const row = Array.from(panel.element.querySelectorAll("li.match-row")).find(
          (candidate) => candidate.dataset.filePath === betaPath,
        );
        const position = [panel.refs.results.scrollTop, panel.refs.results.scrollLeft];
        const open = t.mock.method(lumine.workspace, "open", globalThis.mockResult.resolve(editor));
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {
          panel.activeNavigationIndex = -1;
          panel.groupedReferences = new Map();
        });
        panel.activeNavigationIndex = Number(row.dataset.navigationIndex);
        if (gesture === "click") row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        else await lumine.commands.dispatch(panel.element, "core:confirm");
        await microtasks();
        assert.deepEqual(globalThis.callArgs(reveal), [[panel.refs.results]]);
        assert.equal(open.mock.callCount(), 1);
        assert.equal(open.mock.calls.at(-1).arguments[0], betaPath);
        assert.equal(
          editor.getSelectedBufferRange().isEqual([
            [1, 4],
            [1, 9],
          ]),
          true,
        );
        assert.deepEqual([panel.refs.results.scrollTop, panel.refs.results.scrollLeft], position);
      });
    }

    for (const gesture of ["click", "confirm"]) {
      it(`reports each group expansion and collapse once for ${gesture}`, async (t) => {
        const panel = await showPanel();
        const header = panel.element.querySelector(".path-row");
        const index = Number(header.dataset.navigationIndex);
        panel.activeNavigationIndex = index;
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
        for (const collapsed of [true, false]) {
          reveal.mock.resetCalls();
          if (gesture === "click")
            panel
              .elementAtIndex(index)
              .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          else await lumine.commands.dispatch(panel.element, "core:confirm");
          await microtasks();
          assert.equal(panel.collapsedIndices.has(index), collapsed);
          assert.deepEqual(globalThis.callArgs(reveal), [[panel.refs.results]]);
        }
      });
    }

    it("ignores empty confirmations, foreign rows, context clicks and pin changes", async (t) => {
      const panel = await showPanel();
      const row = panel.element.querySelector(".match-row");
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
      const open = t.mock.method(lumine.workspace, "open", () => {});
      panel.activeNavigationIndex = -1;
      await lumine.commands.dispatch(panel.element, "core:confirm");
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
      const foreign = row.cloneNode(true);
      panel.handleClick({ button: 0, target: foreign });
      panel.togglePinned();
      await microtasks();
      assert.equal(reveal.mock.callCount(), 0);
      assert.equal(open.mock.callCount(), 0);
    });

    it("brings a reusable results panel forward through the workspace", async (t) => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      const editorPane = lumine.workspace.paneForItem(editor);
      editorPane.activateItem(editor);
      editorPane.activate();
      const open = t.mock.method(lumine.workspace, "open");

      assert.equal(await showPanel(), panel);
      assert.equal(open.mock.calls.at(-1).arguments[0], panel);
      const signal = open.mock.calls.at(-1).arguments[1].signal;
      assert.equal(typeof signal.addEventListener, "function");
      assert.equal(signal.aborted, true);
    });

    it("filters core ignored names and refreshes the open panel when they change", async () => {
      const previous = lumine.config.get("core.ignoredNames");
      try {
        lumine.config.set("core.ignoredNames", ["beta.js"]);
        editor.setCursorBufferPosition([0, 2]);
        const panel = await showPanel();

        assert.equal(panel.element.querySelectorAll("li.list-nested-item").length, 1);
        assert.equal(panel.element.querySelectorAll("li.match-row").length, 2);

        lumine.config.set("core.ignoredNames", []);
        await etch.getScheduler().getNextUpdatePromise();
        assert.equal(panel.groupedReferences.size, 2);
        assert.equal(panel.element.querySelectorAll("li.list-nested-item").length, 2);
        assert.equal(panel.element.querySelectorAll("li.match-row").length, 3);
      } finally {
        lumine.config.set("core.ignoredNames", previous);
      }
    });

    it("does not bind a group icon after a queued result update and panel destruction share a frame", async (t) => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      const icon = panel.element.querySelector(".reference-group-icon");
      assert.equal(icon.isConnected, true);
      const applyTo = lumine.icons.applyTo.bind(lumine.icons);
      const bindings = [];
      t.mock.method(lumine.icons, "applyTo", (element, target, options) => {
        if (element === icon) {
          bindings.push({ attached: element.isConnected, destroyed: panel.destroyed });
        }
        return applyTo(element, target, options);
      });

      panel.moveTo(1);
      let destruction;
      lumine.views.updateDocument(() => {
        destruction = panel.destroy();
      });
      await lumine.views.getNextUpdatePromise();
      await destruction;

      assert.equal(panel.destroyed, true);
      assert.equal(icon.isConnected, false);
      // Keyboard selection changes just two classes and never rebinds an icon.
      assert.deepEqual(bindings, []);
    });

    it("does not open a panel when the provider resolves null", async () => {
      disposables.dispose();
      disposables = new CompositeDisposable();
      addProvider(async () => null);
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      assert.equal(panel, undefined);
    });
  });
});
