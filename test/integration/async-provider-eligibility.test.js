const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const removeTemporaryDirectory = require("../helpers/temporary-directory");

describe("Reference provider eligibility", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, root, previousPaths, leases;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(
        lumine.shell,
        method,
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );
    t.mock.method(
      lumine.application,
      "openWindow",
      ((value) => () => {
        return value;
      })(Promise.resolve()),
    );
    lumine.config.set("find-references.autoHighlight", false);
    lumine.config.set("find-references.skipCurrentReference", false);
    previousPaths = lumine.project.getPaths();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "references-eligibility-"));
    fs.writeFileSync(path.join(root, "source.txt"), "one two\n");
    lumine.project.setPaths([root]);
    leases = [];
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("find-references")).mainModule;
    editor = await lumine.workspace.open(path.join(root, "source.txt"));
    editor.setCursorBufferPosition([0, 1]);
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    if (lumine.packages.isPackageActive("find-references"))
      await lumine.packages.deactivatePackage("find-references");
    if (lumine.packages.isPackageLoaded("find-references"))
      await lumine.packages.unloadPackage("find-references");
    editor?.destroy();
    lumine.project.setPaths(previousPaths);
    for (const setting of ["autoHighlight", "skipCurrentReference"])
      lumine.config.unset(`find-references.${setting}`);
    await removeTemporaryDirectory(root);
    main = editor = root = leases = null;
  });

  function provide(t, supported, range) {
    const find = t.mock.fn(async () => ({
      symbolName: "owned symbol",
      references: [{ path: editor.getPath(), range }],
    }));
    leases.push(
      lumine.packages.serviceHub.provide("find-references.provider", "1.0.0", {
        isEditorSupported: supported,
        findReferences: find,
      }),
    );
    return find;
  }

  it("skips an asynchronously unsupported provider and highlights the next eligible result", async (t) => {
    const unsupported = provide(t, async () => false, [
      [0, 4],
      [0, 7],
    ]);
    const supported = provide(t, async () => true, [
      [0, 0],
      [0, 3],
    ]);
    await main.manager.requestReferencesUnderCursor(true);
    assert.equal(unsupported.mock.callCount(), 0);
    assert.equal(supported.mock.callCount(), 1);
    assert.deepEqual(
      main
        .provideFindReferencesMarkers()
        .getMarkersForEditor(editor)
        .map((marker) => marker.getBufferRange().serialize()),
      [
        [
          [0, 0],
          [0, 3],
        ],
      ],
    );
  });

  it("retains first-match order for synchronous eligible providers", async (t) => {
    const first = provide(t, () => true, [
      [0, 0],
      [0, 3],
    ]);
    const second = provide(t, () => true, [
      [0, 4],
      [0, 7],
    ]);
    await main.manager.requestReferencesUnderCursor(true);
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);
  });
});
