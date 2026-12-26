const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const removeTemporaryDirectory = require("../helpers/temporary-directory");

beforeEach((t) => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    if (!(typeof lumine.shell[method]?.mock?.callCount === "function"))
      t.mock.method(lumine.shell, method, async () => {});
  if (!(typeof lumine.application.openWindow?.mock?.callCount === "function"))
    t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Reference command editor targets", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, first, second, scratch, temporary, lease, calls;
  beforeEach(async (t) => {
    if (lumine.packages.isPackageLoaded("find-references"))
      await lumine.packages.unloadPackage("find-references");
    temporary = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "reference-targets-")));
    for (const name of ["first.txt", "second.txt"])
      fs.writeFileSync(path.join(scratch, name), "symbol\n");
    lumine.project.setPaths([scratch]);
    lumine.config.set("find-references.autoHighlight", false);
    lumine.config.set("find-references.skipCurrentReference", false);
    globalThis.attachToDOM(lumine.workspace.getElement());
    first = await lumine.workspace.open(path.join(scratch, "first.txt"));
    const pane = lumine.workspace.paneForItem(first);
    pane.splitRight();
    second = await lumine.workspace.open(path.join(scratch, "second.txt"));
    pane.activate();
    main = (await lumine.packages.activatePackage("find-references")).mainModule;
    calls = t.mock.fn(async (editor) => ({
      symbolName: path.basename(editor.getPath()),
      references: [
        {
          path: editor.getPath(),
          range: [
            [0, 0],
            [0, 6],
          ],
        },
      ],
    }));
    lease = lumine.packages.serviceHub.provide("find-references.provider", "1.0.0", {
      isEditorSupported: () => true,
      findReferences: calls,
    });
  });
  afterEach(async () => {
    lease?.dispose();
    if (lumine.packages.isPackageLoaded("find-references"))
      await lumine.packages.unloadPackage("find-references");
    first?.destroy();
    second?.destroy();
    lumine.project.setPaths([]);
    await removeTemporaryDirectory(scratch);
  });
  for (const command of ["highlight", "show-panel"]) {
    it(`requests ${command} from its inactive split editor`, async () => {
      assert.equal(lumine.workspace.getActiveTextEditor(), first);
      await lumine.commands.dispatch(second.getElement(), "find-references:" + command);
      assert.equal(calls.mock.callCount(), 1);
      assert.equal(calls.mock.calls.at(-1).arguments[0], second);
      if (command === "highlight") {
        const marks = main.provideFindReferencesMarkers();
        assert.equal(marks.getMarkersForEditor(second).length, 1);
        assert.ok(marks.getMarkersForEditor(first).length === 0);
      } else {
        const panels = lumine.workspace
          .getPaneItems()
          .filter((item) => item.getURI?.()?.startsWith("lumine://find-references/results"));
        assert.equal(panels.length, 1);
        assert.equal(panels[0].editor, second);
        assert.equal(panels[0].getTitle(), "References: second.txt");
      }
    });
  }
  it("keeps the ordinary active editor lookup and actual marker", async () => {
    await lumine.commands.dispatch(first.getElement(), "find-references:highlight");
    assert.equal(calls.mock.calls.at(-1).arguments[0], first);
    assert.equal(main.provideFindReferencesMarkers().getMarkersForEditor(first).length, 1);
  });
  it("does not borrow an editor from an unrelated focused surface", async () => {
    const button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    try {
      button.focus();
      await lumine.commands.dispatch(button, "find-references:show-panel");
      assert.equal(calls.mock.callCount(), 0);
      assert.equal(lumine.commands.canDispatch(button, "find-references:show-panel"), false);
    } finally {
      button.remove();
    }
  });
  it("explains when the active file has no reference provider", async (t) => {
    lease.dispose();
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await lumine.commands.dispatch(first.element, "find-references:show-panel");
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["No reference provider is available for this file."]),
      ),
    );
    assert.equal(calls.mock.callCount(), 0);
  });
  it("explains why finding references with multiple cursors cannot proceed", async (t) => {
    first.addCursorAtBufferPosition([0, 3]);
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await lumine.commands.dispatch(first.element, "find-references:show-panel");
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["Finding references requires a single cursor."]),
      ),
    );
    assert.equal(calls.mock.callCount(), 0);
  });
});
