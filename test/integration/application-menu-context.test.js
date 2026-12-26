const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("find-references application menu document context", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, first, second, extra, button, cell, notebook, lease, lookup;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("find-references.autoHighlight", false);
    main = (await lumine.packages.activatePackage("find-references")).mainModule;
    first = await lumine.workspace.open();
    first.setText("first symbol");
    lookup = t.mock.method(
      main.manager,
      "findReferencesAtPosition",
      ((value) => () => {
        return Promise.resolve(value);
      })(null),
    );
  });
  afterEach(async () => {
    lease?.dispose();
    lease = null;
    await lumine.packages.deactivatePackage("find-references");
    button?.remove();
    button = null;
    if (notebook) {
      const pane = lumine.workspace.paneForItem(notebook);
      if (pane) await pane.destroyItem(notebook, true);
    }
    notebook = null;
    cell?.destroy();
    cell = null;
    await lumine.workspace.discardEditorWindows();
    first?.destroy();
  });
  it("requires editor focus and uses the invoking window's editor", async () => {
    extra = await lumine.workspace.openEditorWindow({ show: false });
    second = lumine.workspace.buildTextEditor();
    second.setText("second symbol");
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    button = extra.getDocument().createElement("button");
    extra.getElement().appendChild(button);
    lumine.workspace.paneForItem(first).activate();
    button.focus();
    assert.equal(lumine.workspace.resolveCommandContext(button).embeddedEditor, second);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);
    await lumine.commands.dispatch(button, "find-references:show-panel");
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(lumine.commands.canDispatch(button, "find-references:show-panel"), false);
    await lumine.commands.dispatch(second.element, "find-references:show-panel");
    assert.equal(lookup.mock.calls.at(-1).arguments[0], second);
  });
  it("uses the embedded document editor when a notebook owns the active pane item", async () => {
    cell = lumine.workspace.buildTextEditor();
    cell.setText("notebook symbol");
    const element = document.createElement("div");
    notebook = {
      getTitle: () => "Notebook",
      getElement: () => element,
      getActiveEmbeddedTextEditor: () => cell,
      destroy: () => element.remove(),
    };
    lumine.workspace.getActivePane().activateItem(notebook, { activatePane: true });
    button = document.createElement("button");
    element.appendChild(button);
    button.focus();
    assert.equal(lumine.workspace.getActiveTextEditor(), undefined);
    assert.equal(lumine.workspace.resolveCommandContext(button).embeddedEditor, cell);
    await lumine.commands.dispatch(button, "find-references:show-panel");
    assert.equal(lookup.mock.callCount(), 0);
    element.appendChild(cell.element);
    await lumine.commands.dispatch(cell.element, "find-references:show-panel");
    assert.equal(lookup.mock.calls.at(-1).arguments[0], cell);
  });
  it("does nothing in an empty auxiliary window while the main window still has an editor", async () => {
    extra = await lumine.workspace.openEditorWindow({ show: false });
    button = extra.getDocument().createElement("button");
    extra.getElement().appendChild(button);
    lumine.workspace.paneForItem(first).activate();
    button.focus();
    const context = lumine.workspace.resolveCommandContext(button);
    assert.equal(context.window, extra);
    assert.equal(context.embeddedEditor, undefined);
    assert.equal(context.editor, undefined);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);
    await lumine.commands.dispatch(button, "find-references:show-panel");
    assert.equal(lookup.mock.callCount(), 0);
  });
  it("retains the active-editor fallback for programmatic requests without command context", async () => {
    await main.manager.requestReferencesForPanel();
    assert.equal(lookup.mock.calls.at(-1).arguments[0], first);
  });
});
