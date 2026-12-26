const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Emitter } = require("lumine");

describe("find-references marker layer", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, mainModule, provider, layer, layers, service, consumerDisposable;

  // Minimal stand-in for the layer object a marker host passes to `initialize`
  // and `getItems` (see lib/layer.js in the marker package).
  function makeLayer(t, targetEditor) {
    const fake = {
      editor: targetEditor,
      props: provider,
      cache: new Map(),
      items: [],
      disposables: new CompositeDisposable(),
    };
    fake.update = t.mock.fn(() => {
      const items = provider.getItems(fake);
      if (items) {
        fake.items = items;
      }
    });
    fake.updateSync = fake.update;
    if (provider.initialize) {
      provider.initialize(fake);
    }
    layers.push(fake);
    return fake;
  }

  // Fake service mirroring the facade returned by this package's
  // provideFindReferencesMarkers(): onDidChangeMarkers and
  // getMarkersForEditor(editor).
  function makeFakeService() {
    const emitter = new Emitter();
    const markerLayers = new Map();
    return {
      emitter,
      markerLayers,
      onDidChangeMarkers: (callback) => emitter.on("did-change-markers", callback),
      getMarkersForEditor: (markerEditor) => markerLayers.get(markerEditor)?.getMarkers() || [],
    };
  }

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage("find-references");
    mainModule = pack.mainModule;
    // Detach the connection activate() made to the real manager, so the specs
    // drive the layer through the fake service alone.
    mainModule.markerLayerConnection.dispose();
    provider = mainModule.provideMarkerLayer();
    editor = await lumine.workspace.open();
    editor.setText(Array(50).fill("hello world").join("\n"));
    layers = [];
    layer = makeLayer(t, editor);
    service = makeFakeService();
    consumerDisposable = mainModule.markerLayer.connect(service);
  });

  afterEach(() => {
    consumerDisposable.dispose();
    for (const fake of layers) {
      fake.disposables.dispose();
    }
  });

  function markRanges(...ranges) {
    const markerLayer = editor.addMarkerLayer();
    for (const range of ranges) {
      markerLayer.markScreenRange(range);
    }
    service.markerLayers.set(editor, markerLayer);
    return markerLayer;
  }

  it("activates and provides a marker layer descriptor", () => {
    assert.equal(lumine.packages.isPackageActive("find-references"), true);
    assert.equal(provider.name, "references");
    assert.equal(typeof provider.description, "string");
    assert.equal(provider.merge, true);
    assert.equal(provider.enabled, "find-references.marker.enabled");
    assert.equal(provider.threshold, "find-references.marker.threshold");
    assert.equal(typeof provider.initialize, "function");
    assert.equal(typeof provider.getItems, "function");
  });

  it("pushes reference markers to the layer when the marks change", () => {
    markRanges(
      [
        [2, 0],
        [2, 5],
      ],
      [
        [10, 0],
        [11, 5],
      ],
    );
    service.emitter.emit("did-change-markers");
    assert.ok(layer.update.mock.callCount() > 0);
    assert.deepEqual(layer.items, [
      { row: 2, end: 2 },
      { row: 10, end: 11 },
    ]);
  });

  it("returns raw ranges and leaves sorting and merging to the host", () => {
    // Created out of document order on purpose.
    markRanges(
      [
        [20, 0],
        [20, 5],
      ],
      [
        [3, 0],
        [3, 5],
      ],
    );
    service.emitter.emit("did-change-markers");
    assert.deepEqual(layer.items, [
      { row: 20, end: 20 },
      { row: 3, end: 3 },
    ]);
  });

  it("defers a replacement burst to one read of the current markers at the host poll", (t) => {
    const getMarkers = t.mock.method(service, "getMarkersForEditor");
    layer.update.mock.mockImplementation(() => {});
    const initial = markRanges([
      [2, 0],
      [2, 5],
    ]);
    service.emitter.emit("did-change-markers");
    initial.clear();
    service.emitter.emit("did-change-markers");
    service.emitter.emit("did-change-markers");
    assert.ok(layer.update.mock.callCount() > 0);
    assert.equal(getMarkers.mock.callCount(), 0);

    // The LSP result may replace the marker layer before the host's frame.
    markRanges([
      [12, 0],
      [13, 5],
    ]);
    assert.deepEqual(provider.getItems(layer), [{ row: 12, end: 13 }]);
    assert.equal(getMarkers.mock.callCount(), 1);
  });

  it("clears the layer when all marks are removed", () => {
    const markerLayer = markRanges([
      [2, 0],
      [2, 5],
    ]);
    service.emitter.emit("did-change-markers");
    assert.equal(layer.items.length, 1);

    markerLayer.clear();
    service.emitter.emit("did-change-markers");
    assert.deepEqual(layer.items, []);
  });

  it("takes a fresh layer after the editor's layer detached", (t) => {
    // The layer detaches, then a new one attaches for the same editor. The
    // editor's entry is dropped on detach; holding on to the stale layer
    // would leave the new one unfed.
    layer.disposables.dispose();
    assert.equal(mainModule.markerLayer.layers.has(editor), false);

    const third = makeLayer(t, editor);
    markRanges([
      [7, 0],
      [7, 5],
    ]);
    service.emitter.emit("did-change-markers");
    assert.ok(third.update.mock.callCount() > 0);
    assert.deepEqual(third.items, [{ row: 7, end: 7 }]);
  });

  it("seeds a newly attached layer from existing highlights without a change event", (t) => {
    markRanges([
      [7, 0],
      [7, 5],
    ]);
    layer.disposables.dispose();

    const attached = makeLayer(t, editor);
    assert.ok(attached.update.mock.callCount() > 0);
    assert.deepEqual(attached.items, [{ row: 7, end: 7 }]);
  });

  it("seeds an existing layer when reconnecting to markers without a change event", () => {
    consumerDisposable.dispose();
    const markerLayer = markRanges([
      [12, 0],
      [13, 5],
    ]);
    const replacementService = makeFakeService();
    replacementService.markerLayers.set(editor, markerLayer);
    layer.update.mock.resetCalls();
    assert.deepEqual(layer.items, []);

    consumerDisposable = mainModule.markerLayer.connect(replacementService);
    assert.ok(layer.update.mock.callCount() > 0);
    assert.deepEqual(layer.items, [{ row: 12, end: 13 }]);
  });

  it("ignores events and disposal from an older connection to the same facade", () => {
    const previous = consumerDisposable;
    consumerDisposable = mainModule.markerLayer.connect(service);
    layer.update.mock.resetCalls();

    // Only the current connection may invalidate, even while both subscribe.
    service.emitter.emit("did-change-markers");
    assert.equal(layer.update.mock.callCount(), 1);
    previous.dispose();
    assert.equal(mainModule.markerLayer.marksService, service);
    layer.update.mock.resetCalls();
    service.emitter.emit("did-change-markers");
    assert.equal(layer.update.mock.callCount(), 1);
  });

  it("clears markers on disconnect and stops responding to the retired service", () => {
    markRanges([
      [7, 0],
      [7, 5],
    ]);
    service.emitter.emit("did-change-markers");
    assert.equal(layer.items.length, 1);
    layer.update.mock.resetCalls();
    consumerDisposable.dispose();
    assert.equal(layer.update.mock.callCount(), 1);
    assert.deepEqual(layer.items, []);
    layer.update.mock.resetCalls();
    service.emitter.emit("did-change-markers");
    assert.equal(layer.update.mock.callCount(), 0);
    assert.equal(mainModule.markerLayer.marksService, null);
  });
});
