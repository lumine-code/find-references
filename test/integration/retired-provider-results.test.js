const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Reference results after their owner retires", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, registration, pending, resolve, reject;

  beforeEach(async (t) => {
    for (const name of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("find-references.autoHighlight", false);
    main = (await lumine.packages.activatePackage("find-references")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("symbol\n");
    pending = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    registration = main.consumeFindReferences({
      isEditorSupported: () => true,
      findReferences: () => pending,
    });
  });

  afterEach(async () => {
    registration.dispose();
    if (lumine.packages.isPackageActive("find-references"))
      await lumine.packages.deactivatePackage("find-references");
    lumine.config.unset("find-references.autoHighlight");
  });

  function result() {
    return { symbolName: "symbol", references: [] };
  }

  function panels() {
    return lumine.workspace
      .getPaneItems()
      .filter((item) => item.getURI?.()?.startsWith("lumine://find-references/results"));
  }

  it("opens a real results panel while the provider and package are active", async () => {
    const request = main.manager.requestReferencesForPanel();
    resolve(result());
    await request;
    assert.equal(panels().length, 1);
    assert.equal(panels()[0].getTitle(), "References: symbol");
  });

  it("does not reopen results after the package deactivates", async (t) => {
    const manager = main.manager;
    const marker = t.mock.method(editor, "markBufferRange");
    const open = t.mock.method(lumine.workspace, "open");
    const request = manager.requestReferencesForPanel();
    await lumine.packages.deactivatePackage("find-references");
    resolve(result());
    await request;
    assert.equal(marker.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.ok(panels().length === 0);
  });

  it("does not use a reply from a provider whose registration was removed", async () => {
    const request = main.manager.requestReferencesForPanel();
    registration.dispose();
    resolve(result());
    await request;
    assert.ok(panels().length === 0);
  });

  it("does not try to track a closed source editor", async () => {
    const request = main.manager.requestReferencesForPanel();
    editor.destroy();
    resolve(result());
    await assert.doesNotReject(request);
    assert.ok(panels().length === 0);
  });

  it("does not notify about a retired package request that later rejects", async (t) => {
    const request = main.manager.requestReferencesForPanel();
    await lumine.packages.deactivatePackage("find-references");
    const notify = t.mock.method(lumine.notifications, "addError");
    reject(new Error("retired lookup"));
    await request;
    assert.equal(notify.mock.callCount(), 0);
  });
});
