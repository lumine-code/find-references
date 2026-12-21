const fs = require("fs");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Icon } = require("lumine");
const etch = require("@lumine-code/etch");
const removeTemporaryDirectory = require("./helpers/temporary-directory");
let ReferencesView;

const packageRoot = path.join(__dirname, "..");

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
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
    ReferencesView = require("../lib/references-view");
    delay = lumine.config.get("find-references.delay");

    editor = await lumine.workspace.open(alphaPath);
    await microtasks();
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("find-references");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
    lumine.project.setPaths([]);
    await removeTemporaryDirectory(tempDir);
  });

  it("registers file commands only on non-mini editors", () => {
    const commands = lumine.commands.findCommands({ target: lumine.views.getView(editor) });
    expect(commands.some(({ name }) => name === "find-references:highlight")).toBe(true);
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

  it("does not invoke providers or allocate reference markers for None", async () => {
    const findReferences = jasmine.createSpy("find references").and.returnValue(makeResult());
    addProvider(findReferences);
    editor.setGrammar(lumine.grammars.nullGrammar);
    const allocate = spyOn(editor, "addMarkerLayer").and.callThrough();
    expect(
      lumine.commands.canDispatch(editor.getElement(), "find-references:show-panel"),
    ).toBeFalse();
    expect(await mainModule.manager.findReferencesAtPosition(editor, [0, 1])).toBeNull();
    mainModule.manager.highlightReferences(editor, makeResult().references, true);
    expect(findReferences).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  });

  it("clears a retained None source and avoids previews of other None files", async () => {
    const grammar = editor.getGrammar();
    addProvider(() => makeResult());
    const other = await lumine.workspace.open(betaPath);
    other.setGrammar(lumine.grammars.nullGrammar);
    await mainModule.manager.requestReferencesForPanel({ target: editor.getElement() });
    const view = lumine.workspace.getPaneItems().find((item) => item instanceof ReferencesView);
    expect(view.bufferCache.get(betaPath)).toBeNull();
    expect(view.references.length).toBe(3);
    editor.setGrammar(lumine.grammars.nullGrammar);
    await microtasks();
    expect(view.references).toEqual([]);
    editor.setGrammar(grammar);
    await microtasks();
    expect(view.references.length).toBe(3);
  });

  describe("automatic highlighting", () => {
    it("highlights references after the cursor rests and reports them via find-references.markers", async () => {
      const findReferences = jasmine
        .createSpy("findReferences")
        .and.callFake(async () => makeResult());
      addProvider(findReferences);
      const marks = mainModule.provideFindReferencesMarkers();
      const changed = jasmine.createSpy("changed");
      disposables.add(marks.onDidChangeMarkers(changed));

      editor.setCursorBufferPosition([0, 2]);
      await microtasks();
      expect(findReferences).not.toHaveBeenCalled();

      advanceClock(delay - 1);
      await microtasks();
      expect(findReferences).not.toHaveBeenCalled();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);

      advanceClock(1);
      await microtasks();
      expect(findReferences).toHaveBeenCalled();
      const [calledEditor, point] = findReferences.calls.mostRecent().args;
      expect(calledEditor).toBe(editor);
      expect(point.isEqual([0, 2])).toBe(true);

      // The reference under the cursor is skipped by default, so only the
      // other in-file reference gets an occurrence marker; both service
      // surfaces report the change.
      const markers = marks.getMarkersForEditor(editor);
      expect(markers.length).toBe(1);
      expect(
        markers[0].getBufferRange().isEqual([
          [2, 0],
          [2, 5],
        ]),
      ).toBe(true);
      expect(changed).toHaveBeenCalled();

      // The markers carry a highlight layer decoration with the rebranded
      // class.
      const decoration = mainModule.manager.layerDecorationsForEditors.get(editor);
      expect(decoration.getProperties().type).toBe("highlight");
      expect(decoration.getProperties().class).toBe("find-references-reference");

      // Existing markers remain until the next lookup replaces them.
      changed.calls.reset();
      editor.setCursorBufferPosition([1, 0]);
      expect(marks.getMarkersForEditor(editor)).toEqual(markers);
      expect(changed).not.toHaveBeenCalled();
    });

    function addDeferredProvider() {
      const requests = [];
      const findReferences = jasmine
        .createSpy("findReferences")
        .and.callFake(() => new Promise((resolve) => requests.push(resolve)));
      addProvider(findReferences);
      return { requests, findReferences };
    }

    it("keeps the same markers while moving within a symbol and awaiting the next result", async () => {
      const { requests, findReferences } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();
      const changed = jasmine.createSpy("changed");
      disposables.add(marks.onDidChangeMarkers(changed));

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);
      expect(markers.length).toBe(1);
      changed.calls.reset();

      lumine.commands.dispatch(lumine.views.getView(editor), "core:move-right");
      expect(editor.getCursorBufferPosition().isEqual([0, 3])).toBe(true);
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
      expect(changed).not.toHaveBeenCalled();

      advanceClock(delay - 1);
      expect(findReferences.calls.count()).toBe(1);
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);

      advanceClock(1);
      expect(findReferences.calls.count()).toBe(2);
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
      expect(changed).not.toHaveBeenCalled();

      requests[1](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
      expect(changed).not.toHaveBeenCalled();
    });

    it("ignores an old result while the next cursor position is still debouncing", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);

      editor.setCursorBufferPosition([1, 0]);
      advanceClock(delay);
      editor.setCursorBufferPosition([1, 1]);
      requests[1](null);
      await microtasks();
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);

      advanceClock(delay);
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
      expect(marks.getMarkersForEditor(editor).length).toBe(1);
      expect(
        marks
          .getMarkersForEditor(editor)[0]
          .getBufferRange()
          .isEqual([
            [1, 6],
            [1, 10],
          ]),
      ).toBe(true);
    });

    it("does not replace a newer result with an older response", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      editor.setCursorBufferPosition([1, 0]);
      advanceClock(delay);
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
      expect(markers.length).toBe(1);

      requests[0](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)).toEqual(markers);
      expect(
        markers[0].getBufferRange().isEqual([
          [1, 6],
          [1, 10],
        ]),
      ).toBe(true);
    });

    for (const [name, result] of [
      ["null", null],
      ["empty", { references: [] }],
    ]) {
      it(`clears prior highlights in every editor when the latest result is ${name}`, async () => {
        const betaEditor = await lumine.workspace.open(betaPath, { split: "right" });
        lumine.workspace.paneForItem(editor).activate();
        const { requests } = addDeferredProvider();
        const marks = mainModule.provideFindReferencesMarkers();

        editor.setCursorBufferPosition([0, 2]);
        advanceClock(delay);
        requests[0](makeResult());
        await microtasks();
        expect(marks.getMarkersForEditor(editor).length).toBe(1);
        expect(marks.getMarkersForEditor(betaEditor).length).toBe(1);

        editor.setCursorBufferPosition([1, 0]);
        expect(marks.getMarkersForEditor(editor).length).toBe(1);
        expect(marks.getMarkersForEditor(betaEditor).length).toBe(1);
        advanceClock(delay);
        requests[1](result);
        await microtasks();
        expect(marks.getMarkersForEditor(editor)).toEqual([]);
        expect(marks.getMarkersForEditor(betaEditor)).toEqual([]);
        expect(lumine.notifications.getNotifications().length).toBe(0);
      });
    }

    it("clears highlights on edits and ignores the pre-edit response", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor).length).toBe(1);

      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      editor.getBuffer().insert([1, 0], "changed ");
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
      requests[1](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
    });

    it("clears highlights when adding another cursor and ignores the pending response", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor).length).toBe(1);

      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      editor.addCursorAtBufferPosition([1, 0]);
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
      requests[1](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
    });

    it("clears highlights when automatic highlighting is disabled and ignores pending results", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor).length).toBe(1);

      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      lumine.config.set("find-references.autoHighlight", false);
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
      requests[1](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
    });

    it("ignores a result from the previously active editor", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      const betaEditor = await lumine.workspace.open(betaPath);
      requests[0](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(betaEditor)).toEqual([]);
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
    });

    it("clears highlights when there is no active text editor and ignores pending results", async () => {
      const { requests } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor).length).toBe(1);

      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      mainModule.manager.updateCurrentEditor(null);
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
      requests[1](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
    });

    it("ignores a result after the package has deactivated", async () => {
      const { requests } = addDeferredProvider();
      const manager = mainModule.manager;

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      await lumine.packages.deactivatePackage("find-references");
      requests[0](makeResult());
      await microtasks();
      expect(manager.getMarkersForEditor(editor)).toEqual([]);
      expect(manager.markerLayersForEditors.size).toBe(0);
    });

    it("keeps highlights when a panel request supersedes a pending highlight request", async () => {
      const { requests, findReferences } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);

      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:show-panel");
      const highlight = findReferences.calls.argsFor(1)[2];
      const panel = findReferences.calls.argsFor(2)[2];
      expect(highlight.intent).toBe("highlight");
      expect(highlight.signal.aborted).toBeTrue();
      expect(panel.intent).toBe("panel");
      expect(panel.signal.aborted).toBeFalse();
      requests[1](null);
      await microtasks();
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
      requests[2](null);
      await microtasks();
      advanceClock(delay);
      expect(findReferences.calls.count()).toBe(3);
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);

      editor.setCursorBufferPosition([0, 4]);
      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:show-panel");
      requests[3](null);
      await microtasks();
      advanceClock(delay);
      expect(findReferences.calls.count()).toBe(4);
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
    });

    it("keeps highlights when a panel refresh supersedes a pending highlight request", async () => {
      const { requests, findReferences } = addDeferredProvider();
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      requests[0](makeResult());
      await microtasks();
      const markers = marks.getMarkersForEditor(editor);

      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      const refresh = mainModule.manager.findReferencesAtPosition(
        editor,
        editor.getCursorBufferPosition(),
      );
      requests[1](null);
      await microtasks();
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
      requests[2](null);
      await refresh;

      editor.setCursorBufferPosition([0, 4]);
      const nextRefresh = mainModule.manager.findReferencesAtPosition(
        editor,
        editor.getCursorBufferPosition(),
      );
      requests[3](null);
      await nextRefresh;
      advanceClock(delay);
      expect(findReferences.calls.count()).toBe(5);
      requests[4](makeResult());
      await microtasks();
      expect(marks.getMarkersForEditor(editor)[0]).toBe(markers[0]);
    });

    it("highlights on command even when autoHighlight is disabled", async () => {
      lumine.config.set("find-references.autoHighlight", false);
      addProvider(async () => makeResult());
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([1, 2]);
      advanceClock(delay + 1);
      await microtasks();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);

      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:highlight");
      await microtasks();
      // The cursor sits inside no reference, so both in-file references get
      // markers.
      expect(marks.getMarkersForEditor(editor).length).toBe(2);
    });

    it("does nothing when the provider resolves null", async () => {
      const findReferences = jasmine.createSpy("findReferences").and.resolveTo(null);
      addProvider(findReferences);
      const marks = mainModule.provideFindReferencesMarkers();

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      await microtasks();
      expect(findReferences).toHaveBeenCalled();
      expect(marks.getMarkersForEditor(editor)).toEqual([]);
      expect(lumine.notifications.getNotifications().length).toBe(0);
    });

    it("shows one dismissable error notification when the provider rejects", async () => {
      addProvider(async () => {
        throw new Error("no can do");
      });

      editor.setCursorBufferPosition([0, 2]);
      advanceClock(delay);
      await microtasks();
      let notifications = lumine.notifications.getNotifications();
      expect(notifications.length).toBe(1);
      expect(notifications[0].getType()).toBe("error");
      expect(notifications[0].isDismissable()).toBe(true);
      expect(notifications[0].getOptions().detail).toBe("no can do");

      // Repeated failures reuse the open notification instead of stacking.
      editor.setCursorBufferPosition([2, 2]);
      advanceClock(delay);
      await microtasks();
      expect(lumine.notifications.getNotifications().length).toBe(1);

      // Once dismissed, the next failure may raise a fresh one.
      notifications[0].dismiss();
      editor.setCursorBufferPosition([0, 3]);
      advanceClock(delay);
      await microtasks();
      expect(lumine.notifications.getNotifications().length).toBe(2);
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
      lumine.commands.dispatch(lumine.views.getView(editor), "find-references:show-panel");
      await microtasks();
      return getPanel();
    }

    function selectReference(panel, filePath) {
      const row = Array.from(panel.element.querySelectorAll(".match-row")).find(
        (candidate) => candidate.dataset.filePath === filePath,
      );
      panel.activeNavigationIndex = Number(row.dataset.navigationIndex);
    }

    it("navigates large reference groups and releases collapsed rows", async () => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      const sample = panel.references[0];
      panel.refs.results.style.cssText = "height:180px;flex:none;overflow:auto";
      await panel.update({ references: Array.from({ length: 5000 }, () => ({ ...sample })) });
      expect(panel.element.querySelectorAll(".match-row").length).toBeLessThan(80);
      panel.moveTo(5000);
      expect(panel.activeElement.dataset.navigationIndex).toBe("5000");
      await panel.setGroupCollapsed(0, true);
      expect(panel.element.querySelectorAll(".match-row").length).toBe(0);
      expect(panel.activeNavigationIndex).toBe(0);
      await panel.setGroupCollapsed(0, false);
      panel.moveBy(1);
      expect(panel.activeElement.matches(".match-row")).toBeTrue();
    });

    it("renders grouped results and opens a reference on click", async () => {
      editor.setCursorBufferPosition([2, 2]);
      const panel = await showPanel();
      expect(panel).toBeDefined();
      expect(panel.getTitle()).toContain("hello");
      expect(panel.serialize).toBeUndefined();

      expect(panel.element.querySelectorAll("li.list-nested-item").length).toBe(2);
      const rows = Array.from(panel.element.querySelectorAll("li.match-row"));
      expect(rows.length).toBe(3);
      expect(panel.element.querySelector(".preview-count").textContent).toContain(
        "3 results found in 2 files",
      );
      expect(panel.element.querySelector(".reference-group-icon.icon-file-text")).toExist();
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
      expect(panel.element.querySelector(".reference-group-icon.icon-flame")).toExist();

      // Rows preview the buffer line with the matched segment highlighted.
      const alphaRow = rows.find((row) => row.dataset.filePath === alphaPath);
      expect(alphaRow.querySelector(".preview").textContent).toBe("hello world");
      expect(alphaRow.querySelector(".match").textContent).toBe("hello");

      // A click on a row jumps to the reference.
      const betaRow = rows.find((row) => row.dataset.filePath === betaPath);
      betaRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await microtasks();
      const active = lumine.workspace.getActiveTextEditor();
      expect(active.getPath()).toBe(betaPath);
      expect(
        active
          .getLastSelection()
          .getBufferRange()
          .isEqual([
            [1, 4],
            [1, 9],
          ]),
      ).toBe(true);
    });

    it("navigates with core commands and opens the selected row on confirm", async () => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();

      // Down twice: past the first group header onto its first row.
      lumine.commands.dispatch(panel.element, "core:move-down");
      lumine.commands.dispatch(panel.element, "core:move-down");
      lumine.commands.dispatch(panel.element, "core:confirm");
      await microtasks();

      const active = lumine.workspace.getActiveTextEditor();
      expect(active.getPath()).toBe(alphaPath);
      expect(
        active
          .getLastSelection()
          .getBufferRange()
          .isEqual([
            [0, 0],
            [0, 5],
          ]),
      ).toBe(true);
    });

    it("opens a reference in the detached results window and reuses its open editor", async () => {
      jasmine.useRealClock();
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
        expect(workspace.getActivePane().getContainer().getWindow()).toBe(mainWindow);

        selectReference(panel, betaPath);
        await lumine.commands.dispatch(panel.element, "core:confirm");
        const opened = destination.itemForURI(betaPath);
        expect(workspace.isTextEditor(opened)).toBe(true);
        expect(opened).not.toBe(original);
        expect(opened.getSelectedText()).toBe("hello");
        expect(mainPane.itemForURI(betaPath)).toBe(original);

        lumine.config.set("find-references.splitDirection", "right");
        await lumine.commands.dispatch(panel.element, "core:confirm");
        expect(detached.getEditorContainer().getPanes()).toEqual([destination]);
        expect(destination.itemForURI(betaPath)).toBe(opened);
      } finally {
        lumine.config.set("find-references.splitDirection", previousSplit);
        await workspace.discardEditorWindows();
      }
    });

    it("opens an unopened reference in the existing opposite sibling", async () => {
      jasmine.useRealClock();
      const workspace = lumine.workspace;
      const previousSplit = lumine.config.get("find-references.splitDirection");
      try {
        lumine.config.set("find-references.splitDirection", "right");
        const source = workspace.paneForItem(editor);
        const panel = await showPanel();
        const panelPane = workspace.paneForItem(panel);
        expect(panelPane).not.toBe(source);
        expect(panelPane.findLeftmostSibling()).toBe(source);

        const target = path.join(tempDir, "unopened.js");
        const { range } = panel.references.find((reference) => reference.path === betaPath);
        fs.writeFileSync(target, "first line\nuse hello here\n");
        await panel.update({ references: [{ path: target, range }] });
        selectReference(panel, target);
        const panes = source.getContainer().getPanes().slice();

        await lumine.commands.dispatch(panel.element, "core:confirm");
        expect(source.getContainer().getPanes()).toEqual(panes);
        expect(source.itemForURI(target)?.getSelectedText()).toBe("hello");
      } finally {
        lumine.config.set("find-references.splitDirection", previousSplit);
      }
    });

    it("cancels a late reference when the user has activated another pane", async () => {
      jasmine.useRealClock();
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
      spyOn(workspace, "openTextFile").and.callFake(async (uri, ...args) => {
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

        expect(origin.itemForURI(target)).toBeUndefined();
        expect(origin.getPendingItem()).toBe(preview);
        expect(origin.itemForURI(betaPath)).toBe(preview);
        expect(origin.getActiveItem()).toBe(panel);
        expect(elsewhere.getActiveItem()).toBe(other);
        expect(workspace.getActivePane()).toBe(elsewhere);
      } finally {
        release.resolve();
        await confirmation;
        lumine.config.set("core.allowPendingPaneItems", previousPending);
      }
    });

    for (const retirement of ["close", "move", "replace the results"]) {
      it(`cancels a held reference open when the results ${retirement}`, async () => {
        const workspace = lumine.workspace;
        const panel = await showPanel();
        selectReference(panel, betaPath);
        const pane = workspace.paneForItem(panel);
        let release;
        const open = spyOn(workspace, "open").and.callFake(
          () => new Promise((resolve) => (release = resolve)),
        );
        const unfold = spyOn(editor, "unfoldBufferRow");
        const select = spyOn(editor.getLastSelection(), "setBufferRange");
        const scroll = spyOn(editor, "scrollToZone");
        const opening = lumine.commands.dispatch(panel.element, "core:confirm");
        const { signal } = open.calls.mostRecent().args[1];
        expect(signal.aborted).toBeFalse();
        try {
          if (retirement === "close") await pane.destroyItem(panel, true);
          else if (retirement === "move")
            await workspace.movePaneItem(panel, { splitDirection: "right" });
          else await panel.update({ references: panel.references.slice() });
          expect(signal.aborted).toBeTrue();
        } finally {
          release(editor);
          await opening;
        }
        expect(unfold).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
        expect(scroll).not.toHaveBeenCalled();
      });
    }

    it("does not apply an older confirmation once a new reference is requested", async () => {
      const panel = await showPanel();
      const pending = [];
      spyOn(lumine.workspace, "open").and.callFake(
        (filePath, { signal }) =>
          new Promise((resolve) => pending.push({ resolve, signal, filePath })),
      );
      const select = spyOn(editor.getLastSelection(), "setBufferRange").and.callThrough();
      selectReference(panel, betaPath);
      const older = lumine.commands.dispatch(panel.element, "core:confirm");
      selectReference(panel, alphaPath);
      const newer = lumine.commands.dispatch(panel.element, "core:confirm");
      expect(pending.map(({ filePath }) => filePath)).toEqual([betaPath, alphaPath]);
      expect(pending[0].signal.aborted).toBeTrue();
      expect(pending[1].signal.aborted).toBeFalse();

      pending[0].resolve(editor);
      await older;
      expect(select).not.toHaveBeenCalled();
      pending[1].resolve(editor);
      await newer;
      expect(select).toHaveBeenCalledTimes(1);
      expect(
        editor.getSelectedBufferRange().isEqual([
          [0, 0],
          [0, 5],
        ]),
      ).toBeTrue();
      expect(editor.getSelectedText()).toBe("hello");
    });

    it("reveals the results once for each handled boundary command without scrolling", async () => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      lumine.commands.dispatch(panel.element, "core:move-down");
      lumine.commands.dispatch(panel.element, "core:move-down");
      expect(panel.activeElement.matches(".match-row")).toBeTrue();
      const index = panel.activeNavigationIndex;
      const scrollTop = panel.refs.results.scrollTop;
      const reveal = spyOn(lumine.scrollbars, "reveal");

      for (const command of ["core:move-left", "core:move-right"]) {
        lumine.commands.dispatch(panel.element, command);
        expect(panel.activeNavigationIndex).toBe(index);
        expect(panel.refs.results.scrollTop).toBe(scrollTop);
      }
      expect(reveal.calls.allArgs()).toEqual([[panel.refs.results], [panel.refs.results]]);

      reveal.calls.reset();
      lumine.commands.dispatch(panel.element, "core:move-up");
      expect(reveal).toHaveBeenCalledOnceWith(panel.refs.results);
    });

    it("does not signal navigation for rendering, copying, text or unhandled commands", async () => {
      const panel = await showPanel();
      const reveal = spyOn(lumine.scrollbars, "reveal");
      const copy = spyOn(panel, "copyActiveLine").and.resolveTo();
      await etch.update(panel);
      lumine.commands.dispatch(panel.element, "core:copy");
      panel.element.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
      lumine.commands.dispatch(panel.element, "unknown:navigation");
      expect(copy).toHaveBeenCalledTimes(1);
      expect(reveal).not.toHaveBeenCalled();
    });

    for (const gesture of ["click", "confirm"]) {
      it(`reports a reference once for ${gesture} using its original target`, async () => {
        const panel = await showPanel();
        const row = Array.from(panel.element.querySelectorAll("li.match-row")).find(
          (candidate) => candidate.dataset.filePath === betaPath,
        );
        const position = [panel.refs.results.scrollTop, panel.refs.results.scrollLeft];
        const open = spyOn(lumine.workspace, "open").and.resolveTo(editor);
        const reveal = spyOn(lumine.scrollbars, "reveal").and.callFake(() => {
          panel.activeNavigationIndex = -1;
          panel.groupedReferences = new Map();
        });
        panel.activeNavigationIndex = Number(row.dataset.navigationIndex);
        if (gesture === "click") row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        else await lumine.commands.dispatch(panel.element, "core:confirm");
        await microtasks();
        expect(reveal).toHaveBeenCalledOnceWith(panel.refs.results);
        expect(open).toHaveBeenCalledTimes(1);
        expect(open.calls.mostRecent().args[0]).toBe(betaPath);
        expect(
          editor.getSelectedBufferRange().isEqual([
            [1, 4],
            [1, 9],
          ]),
        ).toBeTrue();
        expect([panel.refs.results.scrollTop, panel.refs.results.scrollLeft]).toEqual(position);
      });
    }

    for (const gesture of ["click", "confirm"]) {
      it(`reports each group expansion and collapse once for ${gesture}`, async () => {
        const panel = await showPanel();
        const header = panel.element.querySelector(".path-row");
        const index = Number(header.dataset.navigationIndex);
        panel.activeNavigationIndex = index;
        const reveal = spyOn(lumine.scrollbars, "reveal");
        for (const collapsed of [true, false]) {
          reveal.calls.reset();
          if (gesture === "click")
            panel
              .elementAtIndex(index)
              .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          else await lumine.commands.dispatch(panel.element, "core:confirm");
          await microtasks();
          expect(panel.collapsedIndices.has(index)).toBe(collapsed);
          expect(reveal).toHaveBeenCalledOnceWith(panel.refs.results);
        }
      });
    }

    it("ignores empty confirmations, foreign rows, context clicks and pin changes", async () => {
      const panel = await showPanel();
      const row = panel.element.querySelector(".match-row");
      const reveal = spyOn(lumine.scrollbars, "reveal");
      const open = spyOn(lumine.workspace, "open");
      panel.activeNavigationIndex = -1;
      await lumine.commands.dispatch(panel.element, "core:confirm");
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
      const foreign = row.cloneNode(true);
      panel.handleClick({ button: 0, target: foreign });
      panel.togglePinned();
      await microtasks();
      expect(reveal).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    });

    it("brings a reusable results panel forward through the workspace", async () => {
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      const editorPane = lumine.workspace.paneForItem(editor);
      editorPane.activateItem(editor);
      editorPane.activate();
      const open = spyOn(lumine.workspace, "open").and.callThrough();

      expect(await showPanel()).toBe(panel);
      expect(open.calls.mostRecent().args[0]).toBe(panel);
      const signal = open.calls.mostRecent().args[1].signal;
      expect(typeof signal.addEventListener).toBe("function");
      expect(signal.aborted).toBe(true);
    });

    it("filters core ignored names and refreshes the open panel when they change", async () => {
      jasmine.useRealClock();
      const previous = lumine.config.get("core.ignoredNames");
      try {
        lumine.config.set("core.ignoredNames", ["beta.js"]);
        editor.setCursorBufferPosition([0, 2]);
        const panel = await showPanel();

        expect(panel.element.querySelectorAll("li.list-nested-item").length).toBe(1);
        expect(panel.element.querySelectorAll("li.match-row").length).toBe(2);

        lumine.config.set("core.ignoredNames", []);
        await etch.getScheduler().getNextUpdatePromise();
        expect(panel.groupedReferences.size).toBe(2);
        expect(panel.element.querySelectorAll("li.list-nested-item").length).toBe(2);
        expect(panel.element.querySelectorAll("li.match-row").length).toBe(3);
      } finally {
        lumine.config.set("core.ignoredNames", previous);
      }
    });

    it("does not bind a group icon after a queued result update and panel destruction share a frame", async () => {
      jasmine.useRealClock();
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      const icon = panel.element.querySelector(".reference-group-icon");
      expect(icon.isConnected).toBe(true);
      const applyTo = lumine.icons.applyTo.bind(lumine.icons);
      const bindings = [];
      spyOn(lumine.icons, "applyTo").and.callFake((element, target, options) => {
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

      expect(panel.destroyed).toBe(true);
      expect(icon.isConnected).toBe(false);
      // Keyboard selection changes just two classes and never rebinds an icon.
      expect(bindings).toEqual([]);
    });

    it("does not open a panel when the provider resolves null", async () => {
      disposables.dispose();
      disposables = new CompositeDisposable();
      addProvider(async () => null);
      editor.setCursorBufferPosition([0, 2]);
      const panel = await showPanel();
      expect(panel).toBeUndefined();
    });
  });
});
