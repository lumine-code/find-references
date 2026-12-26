const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");

describe("Reference requests across a None round trip", () => {
  let manager, editor, grammar, lease;
  const held = () => {
    let resolve;
    return { promise: new Promise((done) => (resolve = done)), resolve: (value) => resolve(value) };
  };
  const flush = async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  };
  beforeEach(async () => {
    const text = await lumine.packages.activatePackage("language-text");
    await text.resourceLoadPromise;
    if (lumine.packages.isPackageLoaded("find-references"))
      await lumine.packages.unloadPackage("find-references");
    lumine.config.set("find-references.autoHighlight", false);
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "reference-none-roundtrip.txt"));
    editor.setText("symbol\n");
    grammar = editor.getGrammar();
    manager = (await lumine.packages.activatePackage("find-references")).mainModule.manager;
  });
  afterEach(async () => {
    lease?.dispose();
    await lumine.packages.unloadPackage("find-references");
    editor.destroy();
  });
  const result = (name) => ({ symbolName: name, references: [] });
  function roundtrip(target = editor) {
    lumine.grammars.assignGrammar(target, lumine.grammars.nullGrammar);
    lumine.grammars.assignGrammar(target, grammar);
    assert.equal(target.getGrammar(), grammar);
  }

  for (const embedded of [false, true]) {
    it(`retires pending provider eligibility for ${embedded ? "an embedded" : "a file"} editor before a fresh request`, async (t) => {
      let target = editor;
      if (embedded) {
        target = lumine.workspace.buildTextEditor();
        target.setText("symbol\n");
        target.getBuffer().setPath(path.join(os.tmpdir(), "reference-embedded-roundtrip.txt"));
        lumine.grammars.assignGrammar(target, grammar);
        globalThis.attachToDOM(target.element);
      }
      const eligibility = held();
      let calls = 0;
      const provider = {
        isEditorSupported: () => (++calls === 1 ? eligibility.promise : true),
        findReferences: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(result("fresh")),
        ),
      };
      lease = manager.addProvider(provider);
      let settled = false;
      const obsolete = manager.findReferencesAtPosition(target, [0, 0]).then((value) => {
        settled = true;
        return value;
      });
      try {
        roundtrip(target);
        await flush();
        assert.equal(settled, true);
        assert.deepEqual(await manager.findReferencesAtPosition(target, [0, 0]), result("fresh"));
        assert.equal(provider.findReferences.mock.callCount(), 1);
        eligibility.resolve(true);
        assert.equal(await obsolete, null);
        assert.equal(provider.findReferences.mock.callCount(), 1);
      } finally {
        eligibility.resolve(true);
        await obsolete;
        if (embedded) target.destroy();
      }
    });
  }

  it("drops an old provider result while a new request finishes before it", async (t) => {
    const response = held();
    const find = t.mock.fn(
      (
        (values) => () =>
          values.shift()
      )([response.promise, Promise.resolve(result("fresh"))]),
    );
    lease = manager.addProvider({ isEditorSupported: () => true, findReferences: find });
    let settled = false;
    const obsolete = manager.findReferencesAtPosition(editor, [0, 0]).then((value) => {
      settled = true;
      return value;
    });
    roundtrip();
    await flush();
    assert.equal(settled, true);
    assert.deepEqual(await manager.findReferencesAtPosition(editor, [0, 0]), result("fresh"));
    response.resolve(result("obsolete"));
    assert.equal(await obsolete, null);
    assert.equal(editor.getText(), "symbol\n");
  });

  it("discards a panel waiting for its view module through the same grammar round trip", async (t) => {
    const View = await manager.loadView();
    const loading = held();
    const load = t.mock.method(
      manager,
      "loadView",
      ((value) => () => {
        return value;
      })(loading.promise),
    );
    const marker = editor.markBufferPosition([0, 0]);
    const open = t.mock.method(lumine.workspace, "open");
    let settled = false;
    const obsolete = manager
      .showReferencesPanel({ result: result("obsolete"), editor, marker })
      .then(() => {
        settled = true;
      });
    roundtrip();
    await flush();
    assert.equal(settled, true);
    assert.equal(marker.isDestroyed(), true);
    load.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })(View),
    );
    const freshMarker = editor.markBufferPosition([0, 0]);
    const fresh = await manager.showReferencesPanel({
      result: result("fresh"),
      editor,
      marker: freshMarker,
    });
    assert.equal(fresh.getTitle(), "References: fresh");
    loading.resolve(View);
    await obsolete;
    assert.equal(open.mock.callCount(), 1);
    assert.equal(fresh.isDestroyed(), false);
    assert.ok(View.pendingContexts.size === 0);
  });

  it("removes only the cancelled panel while a newer opening finishes before the old one", async (t) => {
    const opening = held();
    const realOpen = lumine.workspace.open.bind(lumine.workspace);
    let oldPanel;
    const open = t.mock.method(lumine.workspace, "open", async (...args) => {
      oldPanel = await realOpen(...args);
      await opening.promise;
      return oldPanel;
    });
    const marker = editor.markBufferPosition([0, 0]);
    let settled = false;
    const obsolete = manager
      .showReferencesPanel({ result: result("obsolete"), editor, marker })
      .then(() => {
        settled = true;
      });
    await conditionPromise(() => Boolean(oldPanel));
    roundtrip();
    await conditionPromise(() => settled);
    assert.equal(oldPanel.isDestroyed(), true);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(lumine.workspace.paneForItem(oldPanel), undefined);
    open.mock.mockImplementation(realOpen);
    const fresh = await manager.showReferencesPanel({
      result: result("fresh"),
      editor,
      marker: editor.markBufferPosition([0, 0]),
    });
    assert.equal(fresh.getTitle(), "References: fresh");
    opening.resolve();
    await obsolete;
    assert.equal(fresh.isDestroyed(), false);
    assert.equal(fresh.marker.isDestroyed(), false);
  });
});
